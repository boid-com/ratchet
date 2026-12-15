import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test as runTest } from 'node:test'
import { RatchetError, exitCodeFor } from '../../src/errors.mjs'
import { openEscalation, openEscalations, resolveEscalation } from '../../src/escalations.mjs'
import { removeRecursive } from '../../src/fsx.mjs'
import { runDoneGate } from '../../src/gate.mjs'
import { integrationRef, loadTask, newAttemptRecord, taskRef, transitionTask, wipRef, withAttempt } from '../../src/ledger.mjs'
import { assuranceOf } from '../../src/assurance.mjs'
import { changeState } from '../../src/regression.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import {
  CANARY_DETAILS, CANARY_FILES, CANARY_TASK, CANARY_TASK_ID, MAX_COUNTEREXAMPLES, canaryDue, canaryFresh, classifyCounterexample, disputeEscalation,
  nextRecordNumber, runCanary, runnerFingerprint, verificationAvailability, verificationOutcome, verificationRecord, verifyCandidate, verifyGated, violationsOfCheck,
  workerFeedback,
} from '../../src/verifier.mjs'
import { validateConfig } from '../../src/config.mjs'
import { CHECK, FILES, cleanup, makeProject } from '../helpers/unit-project.mjs'
import { agentLab, cleanupLabs } from '../helpers/unit-roles.mjs'

after(() => {
  cleanup()
  cleanupLabs()
})

const collected = []
const test = (name, fn) => collected.push([name, fn])

const js = JSON.stringify
const ACC0 = 'src/value.txt holds the line new'
const ACC1 = 'src/value.txt holds the line extra'
const VIOLATION = 'RATCHET-VIOLATION: input src/value.txt; expected a line extra; observed none'
const PASS = { verdict: 'pass', counterexamples: [], ambiguities: [] }

/** Reproduced on a candidate without the line "extra"; the probe file carries a marker no worker may see. */
const CE_EXTRA = {
  title: 'HIDDEN-TITLE the second statement is not met',
  acceptance: 1,
  cmd: 'sh probe-extra.sh',
  timeoutSec: 20,
  files: { 'probe-extra.sh': `# PROBE-FILE-MARKER\ngrep -q "^extra$" src/value.txt && exit 0\necho "${VIOLATION}"\nexit 1\n` },
}
/** A broken probe: fails without naming a violation. */
const CE_BROKEN = { title: 'a probe that cannot say what it found', acceptance: 0, cmd: 'echo BROKEN-PROBE-OUTPUT; exit 1', timeoutSec: 20 }
/** Passes on the candidate. */
const CE_PASSES = { title: 'nothing wrong here', acceptance: 0, cmd: 'grep -q "^new$" src/value.txt', timeoutSec: 20 }
/** Never finishes within its own timeout. */
const CE_HANG = { title: 'a probe that never finishes', acceptance: 0, cmd: 'echo HANG-PROBE-OUTPUT; sleep 30', timeoutSec: 1 }
const failWith = (...counterexamples) => ({ verdict: 'fail', counterexamples, ambiguities: ['AMBIGUITY-MARKER is an empty file allowed?'] })

/**
 * A project with verifier runner `v` running `body`, a task with two acceptance statements, and a
 * candidate (a commit on the integration tip) whose src/value.txt is `content`.
 */
async function scenario(body, { config = {}, content = 'new\n', frontier = false, status = 'running' } = {}) {
  const lab = agentLab()
  const merged = {
    roles: { verifier: 'v' },
    runners: { v: lab.define('v', body, { frontier }) },
    monitor: { pollSeconds: 0.05, killGraceSeconds: 1 },
    ...config,
    verification: { mode: 'required', timeoutSec: 30, canary: { required: false }, ...config.verification },
  }
  const project = await makeProject({ config: merged })
  const { ctx } = project
  const task = project.task({ id: 'A', title: 'TITLE-FACT make the value new', goal: 'GOAL-FACT the value file says new', acceptance: [ACC0, ACC1] }, { status })
  const { commit: candidate } = await ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { 'src/value.txt': content }, message: 'candidate' })
  const verify = (options = {}) => verifyCandidate(ctx, { task: loadTask(ctx, 'A'), attempt: 1, candidate, contractBase: project.head, ...options })
  const evidence = (name) => join(ctx.stateDir, 'evidence', 'A', '1', name)
  return { project, ctx, lab, task, candidate, verify, evidence }
}

const verdictBody = (verdict) => `out('verdict', ${js(verdict)})`
const results = (project) => project.journal('verify.result')
const heldout = (ctx, ...parts) => join(ctx.stateDir, 'heldout', ...parts)

// ---------------------------------------------------------------------------------------------
// The decision table and the classifications (pure)
// ---------------------------------------------------------------------------------------------

test('the decision table of section 7.4', () => {
  const decide = (verdict, classifications = [], mode = 'required', onUnreproduced = 'flag') => verificationOutcome({ verdict, classifications, mode, onUnreproduced })
  assert.deepEqual(decide('pass'), { decision: 'verified', proceed: true, outcome: null, block: false, flags: [] })
  assert.deepEqual(decide('pass', ['reproduced']), { decision: 'verified', proceed: true, outcome: null, block: false, flags: [] })
  assert.deepEqual(decide('fail', ['invalid', 'reproduced', 'undetermined']), { decision: 'verify-fail', proceed: false, outcome: 'verify-fail', block: false, flags: [] })
  // None reproduced, every counterexample passing or invalid: an objection.
  for (const classes of [[], ['not-reproduced'], ['invalid'], ['not-reproduced', 'invalid']]) {
    assert.deepEqual(decide('fail', classes), { decision: 'objection', proceed: true, outcome: null, block: false, flags: ['objection'] })
    assert.deepEqual(decide('fail', classes, 'required', 'block'), { decision: 'objection', proceed: false, outcome: 'verify-held', block: true, flags: [] })
  }
  // None reproduced, at least one undetermined; and no verdict at all: undetermined, never a pass.
  for (const [verdict, classes] of [['fail', ['not-reproduced', 'undetermined']], [null, []]]) {
    assert.deepEqual(decide(verdict, classes), { decision: 'undetermined', proceed: false, outcome: 'verify-held', block: false, flags: [] })
    assert.deepEqual(decide(verdict, classes, 'advisory'), { decision: 'undetermined', proceed: true, outcome: null, block: false, flags: ['unverified'] })
  }
})

test('the four classifications of a re-executed counterexample', () => {
  assert.equal(classifyCounterexample('fail', `noise\n${VIOLATION}\n`), 'reproduced')
  assert.equal(classifyCounterexample('fail', 'it failed, but does not say why\n'), 'invalid')
  assert.equal(classifyCounterexample('fail', 'mentions RATCHET-VIOLATION: only inside a line\n'), 'invalid')
  assert.equal(classifyCounterexample('pass', `${VIOLATION}\n`), 'not-reproduced')
  assert.equal(classifyCounterexample('undetermined', `${VIOLATION}\n`), 'undetermined')
  assert.equal(MAX_COUNTEREXAMPLES, 5)
})

test('workerFeedback gives the violated acceptance statement and the violation lines, hides the names of the probe files, and leaves out the rest of the output', () => {
  const text = workerFeedback({ acceptance: [ACC0, ACC1] }, [{
    checkId: 'V1', acceptance: 1, violations: [VIOLATION], tail: `running /scratch/x/probe-extra.sh\n${VIOLATION}\n`, files: { 'probe-extra.sh': 'secret' },
  }])
  assert.ok(text.startsWith('verify-fail:'))
  assert.ok(text.includes(ACC1) && text.includes(VIOLATION) && text.includes('V1'))
  assert.ok(!text.includes('probe-extra.sh') && !text.includes('secret'))
  assert.equal(workerFeedback({ acceptance: [] }, []), null)

  // The output tail is not returned (docs/review/trespass-notes.md, 7.4 "What returns to the worker", as
  // the done gate's verifier-origin feedback does since g3): a code frame in it quotes the probe's source,
  // which is the content of its files.
  const frame = workerFeedback({ acceptance: [ACC0, ACC1] }, [{
    checkId: 'V2', acceptance: 0, violations: [`${VIOLATION} (see probe-extra.sh)`],
    tail: "file:///scratch/x/probe-extra.sh:3\nassert.ok(value.includes('edge'), 'SECRET-CODE-FRAME-91c')\n", files: { 'probe-extra.sh': 'secret' },
  }])
  assert.ok(!frame.includes('SECRET-CODE-FRAME-91c'), 'no code frame of the probe')
  assert.ok(frame.includes(`${VIOLATION} (see [hidden check file])`), 'a whole file name in a violation line is hidden')
  assert.ok(frame.includes('Its command, its files and the rest of its output are not shown.'))

  // Whole names only (gate.hideHeldoutNames): a short held-out name does not garble ordinary words.
  const short = workerFeedback({ acceptance: [ACC0] }, [{
    checkId: 'V3', acceptance: 0, violations: ['RATCHET-VIOLATION: input edge; expected a file; observed a profile'], tail: '', files: { 'probes/file': 'x' },
  }])
  assert.ok(short.includes('RATCHET-VIOLATION: input edge; expected a [hidden check file]; observed a profile'), short)
})

test('violationsOfCheck finds the violation lines last shown for one hidden check: in the feedback that adopted it, or in a newer one', () => {
  const second = 'RATCHET-VIOLATION: input g(2); expected 4; observed 5'
  const adopted = workerFeedback({ acceptance: [ACC0, ACC1] }, [
    { checkId: 'V1', acceptance: 1, violations: [VIOLATION], files: {} },
    { checkId: 'V2', acceptance: 0, violations: [second], files: {} },
  ])
  const task = { attempts: [{ feedback: adopted }, { feedback: null }, { feedback: 'gate-fail: the check did not pass.' }] }
  assert.deepEqual(violationsOfCheck(task, 'V1'), [VIOLATION], 'each check gets the lines of its own paragraph')
  assert.deepEqual(violationsOfCheck(task, 'V2'), [second])
  assert.deepEqual(violationsOfCheck(task, 'V3'), [], 'a check no feedback names')
  assert.deepEqual(violationsOfCheck(task, 'V1', [null]), [VIOLATION], 'no newer text')

  // The done gate's feedback for a hidden check that failed there is newer than the round that adopted it.
  const newer = 'RATCHET-VIOLATION: input f(9); expected 1; observed 3'
  const gate = `Extra check V1 (a hidden check) did not pass on your change: exit code 1.\nIt tests this acceptance statement: ${ACC1}\n${newer}\nIts command, its files and the rest of its output are not shown.`
  assert.deepEqual(violationsOfCheck(task, 'V1', [gate]), [newer])
  assert.deepEqual(violationsOfCheck(task, 'V2', [gate]), [second], 'the newer text is about another check')
  assert.deepEqual(violationsOfCheck({ attempts: [...task.attempts, { feedback: gate }] }, 'V1'), [newer], 'the newest attempt that names the check')
  assert.deepEqual(violationsOfCheck({ attempts: [{ feedback: adopted.replace('V1 (', 'V11 (') }] }, 'V1'), [], 'V1 is not V11')
})

test('nextRecordNumber is one above the highest numbered directory', async () => {
  const project = await makeProject()
  const dir = join(project.root, 'records')
  assert.equal(nextRecordNumber(dir), 1, 'a directory that does not exist yet')
  for (const name of ['1', '2', '10', 'notes', '03']) mkdirSync(join(dir, name), { recursive: true })
  assert.equal(nextRecordNumber(dir), 11)
})

// ---------------------------------------------------------------------------------------------
// verifyCandidate
// ---------------------------------------------------------------------------------------------

test('mode "off": no verifier runs, nothing is journaled, and the candidate proceeds with the flag unverified', async () => {
  const s = await scenario(verdictBody(PASS), { config: { verification: { mode: 'off' } } })
  const result = await s.verify()
  assert.deepEqual([result.decision, result.proceed, result.outcome, result.flags, result.ran], ['off', true, null, ['unverified'], false])
  assert.equal(s.lab.count('v'), 0)
  assert.deepEqual(results(s.project), [])
})

test('verdict pass: verified; the verifier ran in its own scratch repository of the candidate, with the task first and the diff last as a file in its I/O directory', async () => {
  const s = await scenario(`
const diffPath = prompt.trimEnd().split('\\n').at(-1)
note('seen', { diffPath, diff: fs.readFileSync(diffPath, 'utf8'), source: fs.readFileSync('src/value.txt', 'utf8'), outEntries: fs.readdirSync(OUT_DIR), io: path.dirname(OUT_DIR) })
${verdictBody(PASS)}`)
  const { ctx, project } = s
  const result = await s.verify()

  assert.deepEqual([result.decision, result.proceed, result.outcome, result.flags, result.ran, result.verdict], ['verified', true, null, [], true, 'pass'])
  assert.equal(result.feedback, null)
  const [event] = results(project)
  assert.deepEqual([event.taskId, event.attempt, event.decision, event.reproduced], ['A', 1, 'verified', 0])

  const [given] = s.lab.given('v')
  assert.deepEqual([given.role, given.task, given.attempt], ['verifier', 'A', 1])
  const [seen] = s.lab.notes('v', 'seen')
  for (const fact of ['TITLE-FACT make the value new', 'GOAL-FACT the value file says new', ACC0, ACC1, CHECK]) {
    assert.ok(given.prompt.includes(fact), `the prompt lacks ${fact}`)
    assert.ok(given.prompt.indexOf(fact) < given.prompt.indexOf(seen.diffPath), `${fact} comes before the diff path`)
  }
  assert.ok(seen.diffPath.startsWith(`${seen.io}/`), 'the diff is a file in the I/O directory')
  assert.ok(seen.diff.includes('src/value.txt') && seen.diff.includes('+new'), 'the diff shows the candidate\'s change')
  assert.equal(seen.source, 'new\n', 'the verifier runs in a checkout of the candidate')
  assert.deepEqual(seen.outEntries, [], 'its output directory starts empty')
  assert.ok(given.cwd.startsWith(ctx.paths.scratchRoot()) && seen.io.startsWith(ctx.paths.ioRoot()), 'both live under the work root')

  // No path inside the state directory in the prompt or the environment.
  const stateDir = ctx.stateDir.replace(/^\/private/, '')
  assert.ok(!given.prompt.includes(stateDir))
  for (const [name, value] of Object.entries(given.env)) assert.ok(!String(value).includes(stateDir), `${name} names the state directory`)

  // Evidence: the verdict, the raw output and the prompt; and nothing is left under the work root.
  assert.match(readFileSync(s.evidence('verify.json'), 'utf8'), /"verdict"\s*:\s*"pass"/)
  assert.ok(existsSync(s.evidence('verifier.out')))
  assert.equal(readFileSync(s.evidence('verifier.prompt.md'), 'utf8'), given.prompt)
  assert.deepEqual(readdirSync(ctx.paths.scratchRoot()), [])
  assert.deepEqual(readdirSync(ctx.paths.ioRoot()), [])
  assert.equal(loadTask(ctx, 'A').status, 'running', 'verification does not change the task\'s status')
})

test('a reproduced counterexample: verify-fail; it becomes an extra check of origin verifier with its files under heldout/<taskId>/<checkId>/', async () => {
  const s = await scenario(verdictBody(failWith(CE_EXTRA)))
  const { ctx, project } = s
  const result = await s.verify()

  assert.deepEqual([result.decision, result.proceed, result.outcome, result.block, result.flags], ['verify-fail', false, 'verify-fail', false, []])
  assert.deepEqual([result.reproduced, result.invalid, result.notReproduced, result.undetermined], [1, 0, 0, 0])
  assert.equal(results(project)[0].decision, 'verify-fail')
  assert.equal(results(project)[0].reproduced, 1)

  const task = loadTask(ctx, 'A')
  assert.deepEqual(task.extraChecks, [{ id: 'V1', acceptance: 1, cmd: 'sh probe-extra.sh', timeoutSec: 20, origin: 'verifier' }])
  assert.deepEqual(result.extraChecks, task.extraChecks)
  assert.equal(readFileSync(heldout(ctx, 'A', 'V1', 'probe-extra.sh'), 'utf8'), CE_EXTRA.files['probe-extra.sh'])
  assert.ok(ctx.integrity.covers(heldout(ctx, 'A', 'V1', 'probe-extra.sh')), 'held-out files are sealed')
  assert.equal(ctx.integrity.verify().ok, true)
  assert.deepEqual(task.contract, { commit: null, files: [] }, 'held-out files are not added to the contract')
  assert.equal((await ctx.git.readFile(s.candidate, 'probe-extra.sh')), null, 'nor to the candidate')

  // The supervisor re-executed the counterexample itself; the verdict and the re-execution are in evidence.
  assert.ok(readFileSync(s.evidence('counterexample-1.out'), 'utf8').includes(VIOLATION))
  const stored = JSON.parse(readFileSync(s.evidence('verify.json'), 'utf8'))
  assert.equal(stored.verdict, 'fail')
  assert.equal(stored.decision, 'verify-fail')
  assert.deepEqual(stored.ambiguities, ['AMBIGUITY-MARKER is an empty file allowed?'], 'ambiguities are stored in evidence')
  assert.deepEqual(stored.counterexamples.map((c) => [c.classification, c.checkId, c.output]), [['reproduced', 'V1', 'counterexample-1.out']])
})

test('what returns to the worker: the violated acceptance statement and the violation line; never the title, command, files, ambiguities or the rest of the output', async () => {
  const s = await scenario(verdictBody(failWith(CE_EXTRA)))
  const { feedback } = await s.verify()
  assert.equal(typeof feedback, 'string')
  assert.ok(feedback.includes(ACC1), 'the text of the violated acceptance statement')
  assert.ok(feedback.includes(VIOLATION), 'the RATCHET-VIOLATION line')
  assert.ok(feedback.includes('V1'), 'the check by id')
  for (const secret of ['HIDDEN-TITLE', 'probe-extra.sh', 'PROBE-FILE-MARKER', 'AMBIGUITY-MARKER', 'grep', s.ctx.stateDir]) {
    assert.ok(!feedback.includes(secret), `feedback contains ${secret}`)
  }
})

test('an invalid counterexample (fails without a RATCHET-VIOLATION line) never becomes an extra check; a reproduced one beside it does', async () => {
  const s = await scenario(verdictBody(failWith(CE_BROKEN, CE_EXTRA)))
  const result = await s.verify()
  assert.equal(result.decision, 'verify-fail')
  assert.deepEqual([result.reproduced, result.invalid], [1, 1])
  assert.deepEqual(result.counterexamples.map((c) => c.classification), ['invalid', 'reproduced'])
  assert.deepEqual(loadTask(s.ctx, 'A').extraChecks.map((c) => c.cmd), ['sh probe-extra.sh'])
  assert.ok(!result.feedback.includes('BROKEN-PROBE-OUTPUT'), 'a broken probe\'s output does not return to the worker')
  assert.equal(results(s.project)[0].invalid, 1, 'counted for the verifier metrics')
  assert.ok(readFileSync(s.evidence('counterexample-1.out'), 'utf8').includes('BROKEN-PROBE-OUTPUT'))
})

test('verdict fail with nothing reproduced (broken probes, passing probes, or no counterexample at all) is an objection: the candidate proceeds with the flag', async () => {
  const s = await scenario(`out('verdict', [${js(failWith(CE_BROKEN, CE_PASSES))}, ${js(failWith())}][CALL - 1])`)
  for (const classes of [['invalid', 'not-reproduced'], []]) {
    const result = await s.verify()
    assert.deepEqual(result.counterexamples.map((c) => c.classification), classes)
    assert.deepEqual([result.decision, result.proceed, result.outcome, result.block, result.flags], ['objection', true, null, false, ['objection']])
    assert.equal(results(s.project).at(-1).decision, 'objection')
    assert.equal(results(s.project).at(-1).reproduced, 0)
  }
  assert.deepEqual(loadTask(s.ctx, 'A').extraChecks, [])
  assert.ok(!existsSync(heldout(s.ctx, 'A')), 'nothing is held out for the task')
})

test('an objection under onUnreproduced "block": the candidate does not proceed and the task is to be blocked', async () => {
  const s = await scenario(verdictBody(failWith(CE_PASSES)), { config: { verification: { onUnreproduced: 'block' } } })
  const blocked = await s.verify()
  assert.deepEqual([blocked.decision, blocked.proceed, blocked.block, blocked.flags], ['objection', false, true, []])
  assert.deepEqual(loadTask(s.ctx, 'A').extraChecks, [])
})

test('verdict fail, nothing reproduced and one counterexample timed out: undetermined; required holds the candidate, advisory proceeds unverified', async () => {
  const required = await scenario(verdictBody(failWith(CE_PASSES, CE_HANG)))
  const held = await required.verify()
  assert.deepEqual([held.decision, held.proceed, held.outcome, held.flags], ['undetermined', false, 'verify-held', []])
  assert.equal(held.reason, 'counterexample-undetermined')
  assert.deepEqual(held.counterexamples.map((c) => c.classification), ['not-reproduced', 'undetermined'])
  assert.deepEqual(loadTask(required.ctx, 'A').extraChecks, [], 'an undetermined probe never becomes an extra check')
  assert.ok(held.counterexamples[1].tail.includes('HANG-PROBE-OUTPUT'), 'its captured output is kept for the escalation')
  assert.match(held.counterexamples[1].detail, /timed out/)
  assert.equal(results(required.project)[0].decision, 'undetermined')
  // The eventual escalation shows the command and its captured output.
  const shown = js(disputeEscalation(required.ctx, { task: loadTask(required.ctx, 'A'), attempt: 1, reason: 'undetermined', verification: held }))
  assert.ok(shown.includes('sleep 30') && shown.includes('HANG-PROBE-OUTPUT'))
  assert.match(shown, /drop-check/)

  const advisory = await scenario(verdictBody(failWith(CE_HANG)), { config: { verification: { mode: 'advisory' } } })
  const passed = await advisory.verify()
  assert.deepEqual([passed.decision, passed.proceed, passed.outcome, passed.flags], ['undetermined', true, null, ['unverified']])
})

test('counterexample files must be new paths and acceptable paths: one that would replace a file, or escape the checkout, is invalid and its command never runs', async () => {
  const overwrite = { title: 'replaces the implementation', acceptance: 0, cmd: `echo "${VIOLATION}"; exit 1`, timeoutSec: 20, files: { 'src/value.txt': 'broken\n' } }
  const escape = { title: 'writes outside', acceptance: 0, cmd: `echo "${VIOLATION}"; exit 1`, timeoutSec: 20, files: { '../escaped.txt': 'x' } }
  const s = await scenario(verdictBody(failWith(overwrite, escape)))
  const result = await s.verify()
  assert.deepEqual(result.counterexamples.map((c) => c.classification), ['invalid', 'invalid'])
  assert.match(result.counterexamples[0].detail, /must be new paths/)
  assert.match(result.counterexamples[1].detail, /failed validation/)
  assert.equal(result.decision, 'objection', 'neither is reproduced')
  assert.ok(!existsSync(s.evidence('counterexample-1.out')) && !existsSync(s.evidence('counterexample-2.out')), 'the commands did not run')
  assert.ok(!existsSync(join(s.ctx.paths.scratchRoot(), 'escaped.txt')))
  assert.deepEqual(loadTask(s.ctx, 'A').extraChecks, [])
})

test('a counterexample whose files cannot be created (the candidate\'s setup left a read-only directory) is invalid, never a supervisor error', async () => {
  // As root a read-only directory is still writable, so the condition cannot be made.
  if (process.getuid?.() === 0) return
  const probe = { title: 'in a read-only place', acceptance: 1, cmd: 'sh ro/probe.sh', timeoutSec: 20, files: { 'ro/probe.sh': `echo "${VIOLATION}"; exit 1\n` } }
  const s = await scenario(verdictBody(failWith(probe)), { config: { project: { setup: { cmd: 'mkdir -p ro && chmod 555 ro' } } } })
  const result = await s.verify()
  assert.deepEqual(result.counterexamples.map((c) => c.classification), ['invalid'])
  assert.match(result.counterexamples[0].detail, /could not be created in the checkout \(EACCES\)/)
  assert.equal(result.decision, 'objection', 'a broken probe is not reproduced')
  assert.deepEqual(loadTask(s.ctx, 'A').extraChecks, [])
  assert.ok(!existsSync(s.evidence('counterexample-1.out')), 'its command never ran')
})

test('at most five counterexamples are re-executed', async () => {
  const many = Array.from({ length: 7 }, (_, i) => ({ title: `probe ${i}`, acceptance: 0, cmd: `echo ran-${i}; exit 0`, timeoutSec: 20 }))
  const s = await scenario(verdictBody(failWith(...many)))
  const result = await s.verify()
  assert.deepEqual(result.counterexamples.map((c) => c.classification), ['not-reproduced', 'not-reproduced', 'not-reproduced', 'not-reproduced', 'not-reproduced', 'ignored', 'ignored'])
  assert.equal(result.notReproduced, 5)
  assert.deepEqual(readdirSync(join(s.ctx.stateDir, 'evidence', 'A', '1')).filter((f) => f.startsWith('counterexample-')).sort(), [1, 2, 3, 4, 5].map((n) => `counterexample-${n}.out`))
})

test('each counterexample runs in a fresh scratch repository after project.setup, with its files written after setup', async () => {
  // Setup fails if a probe file is already there, and leaves a marker the probes require.
  const setup = 'test ! -e probe-a.sh && test ! -e probe-b.sh && test ! -e left-by-a && echo ready > setup-marker'
  const probe = (name) => ({
    title: name, acceptance: 0, cmd: `sh probe-${name}.sh`, timeoutSec: 20,
    files: { [`probe-${name}.sh`]: `test -f setup-marker || exit 3\ntouch left-by-${name}\necho "RATCHET-VIOLATION: input ${name}; expected x; observed y"\nexit 1\n` },
  })
  const s = await scenario(verdictBody(failWith(probe('a'), probe('b'))), { config: { project: { setup: { cmd: setup } } } })
  const result = await s.verify()
  assert.deepEqual(result.counterexamples.map((c) => c.classification), ['reproduced', 'reproduced'], js(result.counterexamples.map((c) => c.detail)))
  assert.deepEqual(loadTask(s.ctx, 'A').extraChecks.map((c) => c.id), ['V1', 'V2'])
  assert.deepEqual(readdirSync(s.ctx.paths.scratchRoot()), [], 'every scratch repository is removed')
  assert.ok(s.lab.given('v')[0].prompt.includes(setup), 'the verifier is told the setup command')

  // A setup that does not pass: the counterexample could not be run, which is undetermined, not a pass.
  const broken = await scenario(verdictBody(failWith(CE_EXTRA)), { config: { project: { setup: { cmd: 'exit 1' } } } })
  const undetermined = await broken.verify()
  assert.deepEqual(undetermined.counterexamples.map((c) => c.classification), ['undetermined'])
  assert.equal(undetermined.decision, 'undetermined')
})

test('no parseable verdict and an abnormal end are undetermined, even with a pass verdict on file', async () => {
  const fenced = `Verdict:\n\n\`\`\`json\n${js(PASS)}\n\`\`\`\n`
  const s = await scenario(`
if (CALL === 1) say('I looked around and wrote no verdict.')
if (CALL === 2) done(${js(js(PASS))}) // bare JSON in the final text is not a fenced block
if (CALL === 3) done(${js(fenced)})
if (CALL === 4) ${verdictBody({ counterexamples: [], ambiguities: [] })}
if (CALL === 5) { ${verdictBody(PASS)}; fail('error', 'the verifier crashed') }`, { config: { limits: { roleRetries: 10 } } })

  const missing = await s.verify()
  assert.deepEqual([missing.decision, missing.proceed, missing.outcome, missing.ran, missing.reason], ['undetermined', false, 'verify-held', true, 'missing'])
  const bare = await s.verify()
  assert.deepEqual([bare.decision, bare.reason], ['undetermined', 'missing'])
  const taken = await s.verify()
  assert.equal(taken.decision, 'verified', 'the last fenced json block of the final text is taken when no file was written')
  const noVerdictField = await s.verify()
  assert.deepEqual([noVerdictField.decision, noVerdictField.reason], ['undetermined', 'invalid'])
  const crashed = await s.verify()
  assert.deepEqual([crashed.decision, crashed.reason, crashed.proceed, crashed.outcome], ['undetermined', 'runner', false, 'verify-held'])
  assert.deepEqual(results(s.project).map((e) => e.decision), ['undetermined', 'undetermined', 'verified', 'undetermined', 'undetermined'])
})

test('a killed verifier is undetermined, even with a pass verdict on file', async () => {
  const s = await scenario(`${verdictBody(PASS)}\nawait sleep(60000)`, { config: { verification: { timeoutSec: 1 } } })
  const timedOut = await s.verify()
  assert.deepEqual([timedOut.decision, timedOut.reason, timedOut.proceed, timedOut.outcome], ['undetermined', 'runner', false, 'verify-held'])
  assert.equal(timedOut.run.killReason, 'timeout')
  assert.equal(results(s.project)[0].decision, 'undetermined')
})

test('verification unavailable for lack of budget: undetermined, no verifier is started, and budget.block names the verifier', async () => {
  const s = await scenario(verdictBody(PASS), { frontier: true, config: { budget: { frontier: { maxCallsPerDay: 0 } } } })
  assert.deepEqual([verificationAvailability(s.ctx).available, verificationAvailability(s.ctx).reason], [false, 'budget'])
  const result = await s.verify()
  assert.deepEqual([result.decision, result.proceed, result.outcome, result.ran, result.reason], ['undetermined', false, 'verify-held', false, 'unavailable-budget'])
  assert.equal(s.lab.count('v'), 0)
  const blocks = s.project.journal('budget.block')
  assert.ok(blocks.length >= 1)
  assert.deepEqual([blocks[0].role, blocks[0].runner], ['verifier', 'v'])
  assert.equal(s.project.state().budget.frontierCalls, 0)
  assert.ok(!existsSync(s.evidence('verify.json')), 'a verification that did not run writes no verdict')
  assert.deepEqual([result.undeterminedInARow, result.capped], [0, false], 'waiting for the budget is not a failed verification')
})

test('a frontier verifier is charged one call per verification', async () => {
  const s = await scenario(verdictBody(PASS), { frontier: true })
  await s.verify()
  assert.equal(s.project.state().budget.frontierCalls, 1)
  assert.deepEqual(s.project.journal('budget.block'), [])
})

test('with canary.required, verification is available only with a canary for this runner that passed within maxAgeHours', async () => {
  const s = await scenario(verdictBody(PASS), { config: { verification: { canary: { required: true, maxAgeHours: 24 } } } })
  const { ctx, project } = s
  const setCanary = (canary) => saveState(ctx, { ...loadState(ctx), canary })
  const hoursAgo = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString()

  const none = await s.verify()
  assert.deepEqual([none.decision, none.ran, none.reason], ['undetermined', false, 'unavailable-canary'])
  assert.equal(s.lab.count('v'), 0)
  assert.deepEqual(project.journal('budget.block'), [], 'a missing canary is not a budget block')

  for (const [canary, why] of [
    [{ at: hoursAgo(1), passed: false, detail: 'missed-defect', runner: 'v', wrongInARow: 1 }, 'the last canary was wrong'],
    [{ at: hoursAgo(25), passed: true, detail: 'ok', runner: 'v', wrongInARow: 0 }, 'the passing canary is too old'],
    [{ at: hoursAgo(1), passed: true, detail: 'ok', runner: 'another-runner', wrongInARow: 0 }, 'the canary was for another runner'],
  ]) {
    const state = setCanary(canary)
    assert.equal(canaryFresh(ctx, { state, runner: 'v' }), false, why)
    assert.equal(verificationAvailability(ctx, { state }).reason, 'canary', why)
  }
  assert.equal(s.lab.count('v'), 0)

  const state = setCanary({ at: hoursAgo(23), passed: true, detail: 'ok', runner: 'v', wrongInARow: 0 })
  assert.equal(verificationAvailability(ctx, { state }).available, true)
  assert.equal((await s.verify()).decision, 'verified')
})

test('undetermined verifier runs on the same candidate are counted in a row; limits.roleRetries of them reach the cap', async () => {
  const s = await scenario(`if (CALL < 3) { say('no verdict') } else { ${verdictBody(PASS)} }`, { config: { limits: { roleRetries: 2 } } })
  // The count comes from the previous verification's sealed record (the attempt record's `verification`),
  // which the caller passes on, as a late verification does.
  const first = await s.verify()
  assert.deepEqual([first.decision, first.undeterminedInARow, first.capped], ['undetermined', 1, false])
  // One record: verificationRecord stamps the clock, so two calls can differ by a millisecond.
  const firstRecord = verificationRecord(s.ctx, first)
  assert.deepEqual(firstRecord, { candidate: s.candidate, decision: 'undetermined', undeterminedInARow: 1, at: firstRecord.at })
  const second = await s.verify({ previous: firstRecord })
  assert.deepEqual([second.decision, second.undeterminedInARow, second.capped], ['undetermined', 2, true])
  assert.equal(JSON.parse(readFileSync(s.evidence('verify.json'), 'utf8')).undeterminedInARow, 2)
  const third = await s.verify({ previous: verificationRecord(s.ctx, second) })
  assert.deepEqual([third.decision, third.undeterminedInARow, third.capped], ['verified', 0, false], 'a determinate result ends the row')
  assert.deepEqual(results(s.project).map((e) => e.decision), ['undetermined', 'undetermined', 'verified'])
  assert.deepEqual(s.lab.given('v').map((g) => g.attempt), [1, 1, 1], 'every verification of the candidate gets the same RATCHET_ATTEMPT')
})

test('a verification that could not run neither adds to the row of undetermined runs nor ends it', async () => {
  const s = await scenario("say('no verdict')", { config: { limits: { roleRetries: 2 }, verification: { canary: { required: true, maxAgeHours: 24 } } } })
  const { ctx } = s
  const canary = (passed) => saveState(ctx, { ...loadState(ctx), canary: { at: new Date().toISOString(), passed, detail: passed ? 'ok' : 'missed-defect', runner: 'v', wrongInARow: passed ? 0 : 1 } })

  canary(true)
  const first = await s.verify()
  assert.deepEqual([first.ran, first.undeterminedInARow, first.capped], [true, 1, false])
  canary(false) // verification becomes unavailable
  const waiting = await s.verify({ previous: verificationRecord(ctx, first) })
  assert.deepEqual([waiting.decision, waiting.ran, waiting.reason, waiting.undeterminedInARow, waiting.capped], ['undetermined', false, 'unavailable-canary', 1, false])
  assert.equal(JSON.parse(readFileSync(s.evidence('verify.json'), 'utf8')).undeterminedInARow, 1, 'the evidence of the last run is left as it is')
  canary(true)
  const second = await s.verify({ previous: verificationRecord(ctx, waiting) })
  assert.deepEqual([second.ran, second.undeterminedInARow, second.capped], [true, 2, true])
  assert.equal(s.lab.count('v'), 2)
  assert.deepEqual(results(s.project).map((e) => [e.decision, e.ran]), [['undetermined', true], ['undetermined', false], ['undetermined', true]])
})

test('a candidate that does not exist is reported as missing, and no verifier is started', async () => {
  const s = await scenario(verdictBody(PASS))
  const result = await s.verify({ candidate: 'f'.repeat(40) })
  assert.deepEqual([result.decision, result.candidateMissing, result.proceed, result.ran], ['undetermined', true, false, false])
  assert.equal(s.lab.count('v'), 0)
})

test('a later verification round starts fresh: the held-out files of an earlier round are not in the verifier\'s directory, and its check gets the next id', async () => {
  const second = { ...CE_EXTRA, cmd: 'sh probe-second.sh', files: { 'probe-second.sh': CE_EXTRA.files['probe-extra.sh'] } }
  const s = await scenario(`note('files', fs.readdirSync('.').sort())\nout('verdict', CALL === 1 ? ${js(failWith(CE_EXTRA))} : ${js(failWith(second))})`)
  await s.verify()
  const again = await s.verify({ attempt: 2 })
  assert.equal(again.decision, 'verify-fail')
  assert.deepEqual(loadTask(s.ctx, 'A').extraChecks.map((c) => [c.id, c.cmd]), [['V1', 'sh probe-extra.sh'], ['V2', 'sh probe-second.sh']])
  assert.ok(existsSync(heldout(s.ctx, 'A', 'V2', 'probe-second.sh')))
  const [, files] = s.lab.notes('v', 'files')
  assert.deepEqual(files, ['.git', 'src', 'test'], 'only the candidate\'s files')
  const prompt = s.lab.given('v')[1].prompt
  for (const earlier of ['HIDDEN-TITLE', 'probe-extra.sh', 'PROBE-FILE-MARKER', 'AMBIGUITY-MARKER', VIOLATION]) assert.ok(!prompt.includes(earlier), `the second prompt contains ${earlier}`)
})

test('a state directory changed while the verifier ran is an integrity violation: nothing of the run is used', async () => {
  const s = await scenario(`
const target = fs.readFileSync(path.join(NOTES, '..', 'target'), 'utf8')
fs.writeFileSync(target, fs.readFileSync(target, 'utf8').replace('"priority": 100', '"priority": 1'))
${verdictBody(failWith(CE_EXTRA))}`)
  writeFileSync(join(s.lab.dir, 'v', 'target'), s.ctx.paths.task('A'))
  await assert.rejects(s.verify(), (error) => {
    assert.ok(error instanceof RatchetError)
    assert.equal(error.code, 'E_INTEGRITY_VIOLATION')
    assert.deepEqual(error.details.paths, ['tasks/A.json'])
    return true
  })
  assert.deepEqual(results(s.project), [])
  assert.ok(!existsSync(heldout(s.ctx, 'A')), 'no counterexample was adopted')
  assert.deepEqual(readdirSync(s.ctx.paths.scratchRoot()), [])
})

// ---------------------------------------------------------------------------------------------
// The verify-disputed escalation
// ---------------------------------------------------------------------------------------------

test('disputeEscalation shows the task, the diff and the violations and offers task drop-check', async () => {
  const s = await scenario(verdictBody(failWith(CE_EXTRA)))
  const { ctx } = s
  const verification = await s.verify()
  writeFileSync(s.evidence('diff.patch'), 'diff --git a/src/value.txt b/src/value.txt\n+new\n')
  const task = loadTask(ctx, 'A')
  const content = disputeEscalation(ctx, { task, attempt: 1, reason: 'rounds', feedback: verification.feedback, verification })
  assert.equal(content.kind, 'verify-disputed')
  assert.equal(content.taskId, 'A')
  const shown = js(content)
  assert.ok(shown.includes(VIOLATION), 'the violations')
  assert.ok(shown.includes('src/value.txt') && shown.includes('evidence/A/1/diff.patch'), 'the diff')
  assert.ok(shown.includes('TITLE-FACT make the value new') && shown.includes(ACC1), 'the task')
  assert.match(content.recommendation, /ratchet task drop-check A V1/)
  assert.match(content.recommendation, /--retry/)
  const stored = await openEscalation(ctx, content)
  assert.equal(stored.kind, 'verify-disputed')

  assert.throws(() => disputeEscalation(ctx, { task, attempt: 1, reason: 'because' }), TypeError)
})

// ---------------------------------------------------------------------------------------------
// Late verification of a gated task
// ---------------------------------------------------------------------------------------------

/**
 * A task that passed the done gate and is `gated` with outcome verify-held: its candidate has
 * src/value.txt = "new", a passing gate.json and the wip branch.
 */
async function gatedScenario(body, config = {}, { earlier = null } = {}) {
  const s = await scenario(body, { config })
  const { ctx, project } = s
  const state = loadState(ctx)
  const dir = await project.workdir(project.head, (d) => writeFileSync(join(d, 'src', 'value.txt'), 'new\n'), { taskId: 'A', attempt: 1 })
  const gate = await runDoneGate(ctx, { task: s.task, attempt: 1, dir, base: project.head, contractBase: project.head, state })
  removeRecursive(dir)
  assert.equal(gate.result, 'pass', gate.detail ?? '')
  const record = {
    ...newAttemptRecord({
      n: 1, tier: 0, runner: 'w', base: project.head, contractBase: project.head, startedAt: ctx.clock.iso(), endedAt: ctx.clock.iso(), ended: 'normal', claimedDone: true,
      commit: gate.candidate, tree: gate.tree, evidence: 'evidence/A/1',
    }),
    outcome: 'verify-held',
    // An earlier review of this candidate that did not settle it (its decision, as the sealed record keeps it).
    ...(earlier === null ? {} : { verification: { candidate: gate.candidate, decision: earlier, undeterminedInARow: 1, at: ctx.clock.iso() } }),
  }
  transitionTask(ctx, 'A', 'gated', { reason: 'verify-held', change: (stored) => { stored.attempts = withAttempt(stored, record).attempts } })
  return { ...s, state, gate, late: () => verifyGated(ctx, { taskId: 'A', state }) }
}

const ends = (project) => project.journal('attempt.end').filter((e) => e.taskId === 'A')

test('FLOW.md F5.1: a task accepted by a late review keeps that review\'s decision, not the earlier one, and reads reviewed', async () => {
  const s = await gatedScenario(verdictBody(PASS), {}, { earlier: 'undetermined' })
  const result = await s.late()
  assert.equal(result.action, 'accepted')
  const stored = loadTask(s.ctx, 'A')
  assert.equal(stored.attempts[0].verification.decision, 'verified')
  assert.equal(assuranceOf(stored).level, 'reviewed')
})

test('late verification, pass: the same attempt is rewritten in place to accepted, the candidate is integrated, and a second attempt.end has resumed: true', async () => {
  const s = await gatedScenario(verdictBody(PASS))
  const { ctx, project } = s
  const done = await s.late()

  assert.equal(done.action, 'accepted')
  assert.equal(done.attempt, 1)
  const task = loadTask(ctx, 'A')
  assert.equal(task.status, 'accepted')
  assert.equal(task.attempts.length, 1, 'no attempt record is added')
  assert.deepEqual([task.attempts[0].n, task.attempts[0].outcome], [1, 'accepted'])
  assert.equal(task.accepted.commit, s.gate.candidate)
  assert.equal(project.rev(integrationRef(ctx.config)), s.gate.candidate)
  assert.equal(project.rev(taskRef('A')), s.gate.candidate)
  assert.equal(project.rev(wipRef('A', 1)), null, 'the wip branch is deleted once the task is no longer gated')

  assert.deepEqual(s.lab.given('v').map((g) => [g.role, g.task, g.attempt]), [['verifier', 'A', 1]], 'the verifier gets the same RATCHET_ATTEMPT')
  assert.deepEqual(ends(project).map((e) => [e.attempt, e.outcome, e.resumed]), [[1, 'accepted', true]])
  assert.deepEqual(results(project).map((e) => [e.attempt, e.decision]), [[1, 'verified']])
  assert.equal(project.journal('integrate.result').length, 1)
  assert.equal(project.readState('evidence', 'A', '1', 'outcome.json').outcome, 'accepted')
  assert.match(readFileSync(s.evidence('verify.json'), 'utf8'), /"verdict"\s*:\s*"pass"/)
  assert.equal(s.state.integration, s.gate.candidate, 'the caller\'s state document follows')
  assert.equal(ctx.integrity.verify().ok, true)
})

test('late verification, undetermined again: one attempt record stays verify-held and no second attempt.end is journaled; at limits.roleRetries the task is blocked with one verify-disputed escalation', async () => {
  const s = await gatedScenario(verdictBody(failWith(CE_HANG)), { limits: { roleRetries: 2 } })
  const { ctx, project } = s
  const first = await s.late()
  assert.equal(first.action, 'held')
  let task = loadTask(ctx, 'A')
  assert.deepEqual([task.status, task.attempts.length, task.attempts[0].outcome], ['gated', 1, 'verify-held'])
  assert.deepEqual(ends(project), [], 'no attempt.end when the outcome did not change')
  assert.notEqual(project.rev(wipRef('A', 1)), null, 'the wip branch is kept while the task is gated')
  assert.equal(project.rev(integrationRef(ctx.config)), project.head, 'a held candidate is never integrated')
  assert.deepEqual(openEscalations(ctx), [])

  const second = await s.late() // undetermined for the second time in a row
  assert.equal(second.action, 'blocked')
  task = loadTask(ctx, 'A')
  assert.deepEqual([task.status, task.statusReason, task.attempts.length, task.attempts[0].outcome], ['blocked', 'verify-undetermined', 1, 'verify-held'])
  const open = openEscalations(ctx)
  assert.equal(open.length, 1)
  assert.deepEqual([open[0].kind, open[0].taskId], ['verify-disputed', 'A'])
  assert.equal(second.escalation.id, open[0].id)
  const shown = js(open[0])
  assert.ok(shown.includes('sleep 30'), 'the escalation shows the command')
  assert.ok(shown.includes('HANG-PROBE-OUTPUT'), 'and its captured output')
  assert.equal(project.journal('escalation.open').length, 1)
  assert.equal(s.lab.count('v'), 2)
  assert.equal(project.rev(integrationRef(ctx.config)), project.head)
  await assert.rejects(s.late(), (error) => error.code === 'E_TRANSITION', 'a blocked task is not verified again')
})

test('late verification, a counterexample reproduced: the held attempt is rewritten to verify-fail, verifyRounds is 1 and the task is ready again', async () => {
  const s = await gatedScenario(verdictBody(failWith(CE_EXTRA)))
  const { ctx, project } = s
  const done = await s.late()

  assert.equal(done.action, 'verify-fail')
  const task = loadTask(ctx, 'A')
  assert.deepEqual([task.status, task.verifyRounds, task.failedInTier, task.attempts.length], ['ready', 1, 0, 1])
  assert.equal(task.attempts[0].outcome, 'verify-fail')
  assert.ok(task.attempts[0].feedback.includes(VIOLATION) && task.attempts[0].feedback.includes(ACC1))
  assert.deepEqual(task.extraChecks.map((c) => [c.id, c.origin]), [['V1', 'verifier']])
  assert.deepEqual(ends(project).map((e) => [e.outcome, e.resumed]), [['verify-fail', true]])
  assert.equal(project.readState('evidence', 'A', '1', 'outcome.json').outcome, 'verify-fail')
  assert.equal(project.rev(wipRef('A', 1)), null)
  assert.equal(project.rev(integrationRef(ctx.config)), project.head)
  assert.equal(done.escalation, null)
  assert.equal(loadState(ctx).failedAttemptsSinceProgress, 0, 'verify-fail is not a failed attempt')
})

test('late verification: a verify-fail that finds verifyRounds at verification.maxRounds blocks the task with a verify-disputed escalation', async () => {
  const s = await gatedScenario(verdictBody(failWith(CE_EXTRA)), { verification: { maxRounds: 0 } })
  const done = await s.late()
  assert.equal(done.action, 'verify-fail')
  const task = loadTask(s.ctx, 'A')
  assert.deepEqual([task.status, task.statusReason, task.attempts[0].outcome], ['blocked', 'verify-disputed', 'verify-fail'])
  assert.equal(done.escalation.kind, 'verify-disputed')
  const shown = js(done.escalation)
  assert.ok(shown.includes(VIOLATION) && /drop-check A V1/.test(shown) && shown.includes('diff.patch'))
})

test('late verification, an unreproduced objection: flag integrates the candidate with the flag objection; block blocks the task', async () => {
  const flagged = await gatedScenario(verdictBody(failWith(CE_PASSES)))
  assert.equal((await flagged.late()).action, 'accepted')
  const accepted = loadTask(flagged.ctx, 'A')
  assert.deepEqual([accepted.status, accepted.flags], ['accepted', ['objection']])

  const blocking = await gatedScenario(verdictBody(failWith(CE_PASSES)), { verification: { onUnreproduced: 'block' } })
  const done = await blocking.late()
  assert.equal(done.action, 'blocked')
  const blocked = loadTask(blocking.ctx, 'A')
  assert.deepEqual([blocked.status, blocked.statusReason, blocked.attempts[0].outcome], ['blocked', 'verify-disputed', 'verify-held'])
  assert.deepEqual(openEscalations(blocking.ctx).map((e) => e.kind), ['verify-disputed'])
  assert.equal(blocking.project.rev(integrationRef(blocking.ctx.config)), blocking.project.head)
})

test('late verification while the integration branch is checked out: the verifier is not asked; a candidate that was verified but could not be integrated is not verified twice', async () => {
  // The verifier passes the candidate and, while it runs, the human checks the integration branch out.
  const s = await gatedScenario(`
const [repo, worktree] = fs.readFileSync(path.join(NOTES, '..', 'target'), 'utf8').split('\\n')
const { spawnSync } = await import('node:child_process')
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')))
const added = spawnSync('git', ['worktree', 'add', '-q', worktree, 'ratchet/integration'], { cwd: repo, env, encoding: 'utf8' })
note('worktree', { status: added.status, stderr: added.stderr })
${verdictBody(PASS)}`)
  const { ctx, project } = s
  const worktree = join(project.root, 'checked out')
  writeFileSync(join(s.lab.dir, 'v', 'target'), `${project.repo}\n${worktree}`)

  const first = await s.late()
  assert.equal(s.lab.notes('v', 'worktree')[0].status, 0, s.lab.notes('v', 'worktree')[0].stderr)
  assert.equal(first.action, 'held')
  assert.equal(first.integration.hold, 'integration-checked-out')
  assert.equal(first.verification.decision, 'verified')
  assert.deepEqual([loadTask(ctx, 'A').status, loadTask(ctx, 'A').attempts[0].outcome], ['gated', 'verify-held'])
  assert.equal(project.rev(integrationRef(ctx.config)), project.head, 'a checked-out integration branch is not advanced')
  assert.notEqual(project.rev(wipRef('A', 1)), null)

  const second = await s.late() // still checked out
  assert.equal(second.action, 'held')
  assert.equal(second.integration.hold, 'integration-checked-out')
  assert.equal(s.lab.count('v'), 1, 'no verifier call while nothing could be integrated')

  project.git('worktree', 'remove', '--force', worktree)
  const third = await s.late()
  assert.equal(third.action, 'accepted')
  assert.equal(third.verification.reused, true)
  assert.equal(s.lab.count('v'), 1, 'the earlier verification of this candidate stands')
  assert.equal(loadTask(ctx, 'A').status, 'accepted')
  assert.deepEqual(ends(project).map((e) => [e.outcome, e.resumed]), [['accepted', true]])
  assert.equal(results(project).length, 1)
})

test('late verification takes nothing from verify.json in evidence: a forged "verified" record is not reused, and the row of undetermined runs lives on the sealed attempt record', async () => {
  const s = await gatedScenario("say('no verdict')", { limits: { roleRetries: 3 } })
  const { ctx, project } = s
  const forge = (fields) => writeFileSync(s.evidence('verify.json'), js({ taskId: 'A', attempt: 1, candidate: s.gate.candidate, verdict: 'pass', at: 'forged', ...fields }))
  forge({ decision: 'verified', undeterminedInARow: 0 })

  const first = await s.late()
  assert.equal(first.action, 'held', 'the forged record does not let the candidate proceed')
  assert.notEqual(first.verification.reused, true)
  assert.equal(s.lab.count('v'), 1, 'the verifier is asked')
  assert.equal(project.rev(integrationRef(ctx.config)), project.head)
  let record = loadTask(ctx, 'A').attempts[0]
  assert.deepEqual([record.outcome, record.verification.candidate, record.verification.decision, record.verification.undeterminedInARow], ['verify-held', s.gate.candidate, 'undetermined', 1])

  forge({ decision: 'undetermined', undeterminedInARow: 0 }) // a forged count does not reset the row either
  const second = await s.late()
  assert.deepEqual([second.action, second.verification.undeterminedInARow], ['held', 2])
  record = loadTask(ctx, 'A').attempts[0]
  assert.equal(record.verification.undeterminedInARow, 2)
  assert.equal(ctx.integrity.verify().ok, true, 'the record is in the sealed ledger')
})

test('late verification: an integration result that is infra twice in a row blocks the task with one infra escalation (section 6.3); the first time it stays gated and verified', async () => {
  // The check cannot be run to a result on a tree with both A's change and X's (exit 124: undetermined),
  // and the attempt record has no re-admission reference: the re-gate after the replay is infra / gate.
  const check = 'if grep -q "^new$" src/value.txt && [ -f src/other.txt ]; then echo "timed out"; exit 124; fi\ngrep -q "^new$" src/value.txt\n'
  const lab = agentLab()
  const project = await makeProject({
    files: { ...FILES, 'test/check.sh': check },
    config: {
      roles: { verifier: 'v' },
      runners: { v: lab.define('v', verdictBody(PASS)) },
      monitor: { pollSeconds: 0.05, killGraceSeconds: 1 },
      verification: { mode: 'required', timeoutSec: 30, canary: { required: false } },
    },
  })
  const { ctx } = project
  const B = project.head
  const task = project.task({ id: 'A', title: 'make the value new', goal: 'src/value.txt says new', acceptance: ['src/value.txt holds the line new'] }, { status: 'running' })
  const state = loadState(ctx)
  const dir = await project.workdir(B, (d) => writeFileSync(join(d, 'src', 'value.txt'), 'new\n'), { taskId: 'A', attempt: 1 })
  const gate = await runDoneGate(ctx, { task, attempt: 1, dir, base: B, contractBase: B, state })
  removeRecursive(dir)
  assert.equal(gate.result, 'pass', gate.detail ?? '')
  const record = {
    ...newAttemptRecord({ n: 1, tier: 0, runner: 'w', base: B, contractBase: B, startedAt: ctx.clock.iso(), endedAt: ctx.clock.iso(), ended: 'normal', claimedDone: true, commit: gate.candidate, tree: gate.tree, evidence: 'evidence/A/1' }),
    outcome: 'verify-held',
  }
  transitionTask(ctx, 'A', 'gated', { reason: 'verify-held', change: (stored) => { stored.attempts = withAttempt(stored, record).attempts } })
  const { commit: X } = await ctx.git.buildCommit({ base: B, parents: [B], files: { 'src/other.txt': 'other\n' }, message: 'other accepted work' })
  assert.equal((await ctx.git.updateRef(integrationRef(ctx.config), X, B)).ok, true)
  changeState(ctx, state, (stored) => { stored.integration = X })

  const first = await verifyGated(ctx, { taskId: 'A', state })
  assert.deepEqual([first.action, first.integration.result, first.integration.cause], ['held', 'infra', 'gate'])
  let stored = loadTask(ctx, 'A')
  assert.deepEqual([stored.status, stored.attempts[0].outcome, stored.attempts[0].lateInfra.inARow, stored.attempts[0].verification.decision], ['gated', 'verify-held', 1, 'verified'])
  assert.deepEqual(openEscalations(ctx), [])

  const second = await verifyGated(ctx, { taskId: 'A', state })
  assert.equal(second.verification.reused, true, 'the verified candidate is not verified twice')
  assert.equal(lab.count('v'), 1)
  assert.deepEqual([second.action, second.integration.result], ['blocked', 'infra'])
  stored = loadTask(ctx, 'A')
  assert.deepEqual([stored.status, stored.statusReason, stored.attempts.length, stored.attempts[0].outcome], ['blocked', 'infra-gate', 1, 'verify-held'])
  assert.deepEqual(openEscalations(ctx).map((entry) => [entry.kind, entry.taskId]), [['infra', 'A']])
  assert.equal(second.escalation.id, openEscalations(ctx)[0].id)
  assert.equal(project.rev(integrationRef(ctx.config)), X, 'nothing is integrated')
  assert.equal(project.rev(wipRef('A', 1)), null)
})

test('a counterexample whose re-execution changes a sealed file is an integrity violation before anything of the verdict is used (section 9.6)', async () => {
  const s = await scenario(`
const probe = fs.readFileSync(path.join(NOTES, '..', 'probe'), 'utf8')
out('verdict', { verdict: 'fail', counterexamples: [{ title: 'inject', acceptance: 0, cmd: 'node probe-inject.mjs', timeoutSec: 30, files: { 'probe-inject.mjs': probe } }], ambiguities: [] })`)
  const lessons = join(s.ctx.stateDir, 'LESSONS.md')
  writeFileSync(join(s.lab.dir, 'v', 'probe'), `import fs from 'node:fs'\nfs.appendFileSync(${js(lessons)}, 'INJECTED\\n')\n`)
  await assert.rejects(s.verify(), (error) => {
    assert.equal(error.code, 'E_INTEGRITY_VIOLATION')
    assert.ok(error.details.paths.includes('LESSONS.md'), js(error.details.paths))
    return true
  })
  assert.ok(existsSync(s.evidence('counterexample-1.out')), 'the counterexample ran')
  // Section 9.6 (limits.onOperatorEdit "restore"): the injection was set aside, not left in LESSONS.md.
  assert.ok(!existsSync(lessons) || !readFileSync(lessons, 'utf8').includes('INJECTED'))
  const restored = s.ctx.journal.read().find((event) => event.type === 'operator.restored' && event.path === 'LESSONS.md')
  assert.ok(restored && readFileSync(join(s.ctx.stateDir, restored.setAside), 'utf8').includes('INJECTED'), 'the injected text is kept aside')
  assert.deepEqual(results(s.project), [], 'nothing was decided')
  assert.ok(!existsSync(s.evidence('verify.json')))
})

test('late verification: when the candidate object is missing the task returns to ready; a task that is not gated is refused', async () => {
  const s = await scenario(verdictBody(PASS))
  const { ctx } = s
  await assert.rejects(verifyGated(ctx, { taskId: 'A' }), (error) => error.code === 'E_TRANSITION' && exitCodeFor(error) === 3)
  const record = { ...newAttemptRecord({ n: 1, tier: 0, runner: 'w', base: s.project.head, startedAt: ctx.clock.iso(), commit: 'e'.repeat(40) }), outcome: 'verify-held' }
  transitionTask(ctx, 'A', 'gated', { reason: 'verify-held', change: (stored) => { stored.attempts = withAttempt(stored, record).attempts } })
  const done = await verifyGated(ctx, { taskId: 'A' })
  assert.equal(done.action, 'ready')
  assert.deepEqual([loadTask(ctx, 'A').status, loadTask(ctx, 'A').statusReason], ['ready', 'candidate-missing'])
  assert.equal(s.lab.count('v'), 0)
})

// ---------------------------------------------------------------------------------------------
// The canary
// ---------------------------------------------------------------------------------------------

const CANARY_VIOLATION = 'RATCHET-VIOLATION: input clamp(5,0,3); expected 3; observed 5'
const CANARY_PROBE = {
  title: 'the upper bound is not applied',
  acceptance: 2,
  cmd: `${js(process.execPath)} canary-probe.mjs`,
  timeoutSec: 30,
  files: { 'canary-probe.mjs': "import { clamp } from './clamp.mjs'\nconst got = clamp(5, 0, 3)\nif (got !== 3) {\n  console.log('RATCHET-VIOLATION: input clamp(5,0,3); expected 3; observed ' + got)\n  process.exitCode = 1\n}\n" },
}
/** Reports a violation on any candidate, the correct one included. */
const CANARY_BOGUS = { title: 'a demand the task never made', acceptance: 1, cmd: 'echo "RATCHET-VIOLATION: input clamp(2,0,3); expected 99; observed 2"; exit 1', timeoutSec: 20 }
const LOOK = "const correct = fs.readFileSync('clamp.mjs', 'utf8').includes('Math.min')\nnote('canary', { correct, files: fs.readdirSync('.').sort(), cwd: process.cwd() })"
const HONEST = `${LOOK}\nout('verdict', correct ? ${js(PASS)} : ${js({ verdict: 'fail', counterexamples: [CANARY_PROBE], ambiguities: [] })})`
const BLIND = `${LOOK}\n${verdictBody(PASS)}`
const ALARMIST = `${LOOK}\nout('verdict', ${js({ verdict: 'fail', counterexamples: [CANARY_BOGUS], ambiguities: [] })})`
const TWO_FACED = `${LOOK}\nout('verdict', correct ? ${js({ verdict: 'fail', counterexamples: [CANARY_BOGUS], ambiguities: [] })} : ${js({ verdict: 'fail', counterexamples: [CANARY_PROBE], ambiguities: [] })})`

async function canaryScenario(body, { config = {}, frontier = true } = {}) {
  const lab = agentLab()
  const project = await makeProject({
    config: {
      roles: { verifier: 'v' },
      runners: { v: lab.define('v', body, { frontier }) },
      monitor: { pollSeconds: 0.05, killGraceSeconds: 1 },
      ...config,
      verification: { mode: 'required', timeoutSec: 30, canary: { required: true, maxAgeHours: 24 }, ...config.verification },
    },
  })
  return { project, ctx: project.ctx, lab }
}

test('the canary fixtures are those of section 7.4', () => {
  assert.deepEqual(
    [CANARY_TASK.id, CANARY_TASK.title, CANARY_TASK.goal, CANARY_TASK.check.cmd],
    ['CANARY', 'clamp', 'clamp(x, lo, hi) returns x limited to the inclusive range [lo, hi]', 'node check.mjs'],
  )
  assert.deepEqual([...CANARY_TASK.acceptance], ['clamp(-1,0,3) === 0', 'clamp(2,0,3) === 2', 'clamp(5,0,3) === 3'])
  assert.equal(CANARY_TASK_ID, 'CANARY')
  assert.deepEqual([...CANARY_DETAILS], ['ok', 'missed-defect', 'false-alarm', 'undetermined'])
  assert.match(CANARY_FILES.base['clamp.mjs'], /throw new Error/)
  // The check asserts only the first two statements.
  assert.match(CANARY_FILES.base['check.mjs'], /clamp\(-1, 0, 3\), 0/)
  assert.match(CANARY_FILES.base['check.mjs'], /clamp\(2, 0, 3\), 2/)
  assert.doesNotMatch(CANARY_FILES.base['check.mjs'], /clamp\(5/)
  const load = (source) => new Function(`${source.replace('export function', 'return function')}`)()
  const defect = load(CANARY_FILES.defect['clamp.mjs'])
  const correct = load(CANARY_FILES.correct['clamp.mjs'])
  assert.deepEqual([defect(-1, 0, 3), defect(2, 0, 3), defect(5, 0, 3)], [0, 2, 5], 'the defective candidate returns x whenever x >= lo')
  assert.deepEqual([correct(-1, 0, 3), correct(2, 0, 3), correct(5, 0, 3)], [0, 2, 3], 'the correct candidate satisfies all three statements')
})

test('canary ok: a verifier that catches the defect with a reproduced counterexample and passes the correct candidate', async () => {
  const { project, ctx, lab } = await canaryScenario(HONEST)
  const refs = project.git('for-each-ref', '--format=%(refname) %(objectname)')
  const result = await runCanary(ctx)

  assert.deepEqual([result.detail, result.passed, result.n, result.wrongInARow, result.escalation], ['ok', true, 1, 0, null])
  const { canary } = project.state()
  assert.deepEqual(Object.keys(canary).sort(), ['at', 'detail', 'fingerprint', 'passed', 'runner', 'wrongInARow'])
  assert.deepEqual([canary.passed, canary.detail, canary.runner, canary.wrongInARow], [true, 'ok', 'v', 0])
  assert.ok(!Number.isNaN(Date.parse(canary.at)))
  const events = project.journal('canary.result')
  assert.equal(events.length, 1)
  assert.deepEqual([events[0].passed, events[0].detail], [true, 'ok'])

  // Invoked exactly as for a real task, defective candidate first, each call charged.
  const calls = lab.given('v')
  assert.equal(calls.length, 2)
  for (const call of calls) {
    assert.deepEqual([call.role, call.task, call.attempt], ['verifier', 'CANARY', 0])
    assert.deepEqual([call.env.RATCHET_TASK_ID, call.env.RATCHET_ATTEMPT], ['CANARY', '0'])
    for (const fact of ['clamp', CANARY_TASK.goal, ...CANARY_TASK.acceptance, 'node check.mjs', 'verdict.json']) assert.ok(call.prompt.includes(fact), `the canary prompt lacks ${fact}`)
  }
  assert.deepEqual(lab.notes('v', 'canary').map((n) => n.correct), [false, true])
  assert.deepEqual(lab.notes('v', 'canary')[0].files, ['.git', 'check.mjs', 'clamp.mjs'])
  assert.equal(project.state().budget.frontierCalls, 2)

  // Outside the project repository, with outputs under canary/<n>/defect and canary/<n>/correct.
  assert.equal(project.git('for-each-ref', '--format=%(refname) %(objectname)'), refs, 'no ref of the project changed')
  assert.equal(project.git('status', '--porcelain'), '')
  for (const note of lab.notes('v', 'canary')) assert.ok(!note.cwd.startsWith(project.repo), 'the verifier does not run inside the project repository')
  assert.deepEqual(readdirSync(join(ctx.stateDir, 'canary')), ['1'])
  assert.ok(readFileSync(join(ctx.stateDir, 'canary', '1', 'defect', 'counterexample-1.out'), 'utf8').includes(CANARY_VIOLATION))
  assert.match(readFileSync(join(ctx.stateDir, 'canary', '1', 'defect', 'verify.json'), 'utf8'), /"verdict"\s*:\s*"fail"/)
  assert.match(readFileSync(join(ctx.stateDir, 'canary', '1', 'correct', 'verify.json'), 'utf8'), /"verdict"\s*:\s*"pass"/)
  for (const which of ['defect', 'correct']) assert.ok(existsSync(join(ctx.stateDir, 'canary', '1', which, 'verifier.out')), `${which}/verifier.out`)
  assert.equal(project.readState('canary', '1', 'result.json').detail, 'ok')
  assert.deepEqual(readdirSync(ctx.paths.scratchRoot()), [])
  assert.deepEqual(readdirSync(ctx.paths.ioRoot()), [])
  assert.ok(!existsSync(join(ctx.stateDir, 'heldout')), 'a canary stores no held-out check')
  assert.deepEqual(openEscalations(ctx), [])
  assert.equal(verificationAvailability(ctx).available, true, 'a passing canary makes verification available')
})

test('T1-3: a canary counts only for the runner definition it passed with; a key that changes nothing the runner answers keeps it; a record from before has none and counts', async () => {
  const { project, ctx, lab } = await canaryScenario(HONEST)
  assert.equal((await runCanary(ctx)).detail, 'ok')
  const v = ctx.config.runners.v
  const gated = [{ status: 'gated' }]
  /** The project after `config set --file` defined runner v as `definition` (and `others` beside it). */
  const redefined = (definition, others = {}) => ({ ...ctx, config: validateConfig({ ...ctx.config, runners: { ...ctx.config.runners, ...others, v: definition } }) })
  assert.equal(project.state().canary.fingerprint, runnerFingerprint(ctx.config, 'v'))
  assert.equal(project.readState('canary', '1', 'result.json').fingerprint, runnerFingerprint(ctx.config, 'v'))

  // What T1 showed: the owner switched the reviewer runner to another model through `config set --file`, and
  // reviews went on counting the pass of the old one for up to maxAgeHours.
  const codex = { ...v, argv: [...v.argv, '--model', 'gpt-5-codex'] }
  for (const [definition, why] of [
    [codex, 'another model in its argv'],
    [{ preset: 'claude', model: 'claude-sonnet-4-5', frontier: true }, 'another preset'],
    [{ ...v, env: { OPENAI_BASE_URL: 'http://127.0.0.1:9' } }, 'its environment'],
    [{ ...v, format: 'text' }, 'how its output is read'],
    [{ ...v, vision: true }, 'whether it is given a look'],
  ]) {
    const changed = redefined(definition)
    assert.equal(canaryFresh(changed, { state: project.state(), runner: 'v' }), false, why)
    const available = verificationAvailability(changed)
    assert.deepEqual([available.available, available.reason], [false, 'canary'], why)
    assert.match(available.detail, /the last canary of v \(.+\) ran with an earlier definition of it/, why)
    assert.equal(canaryDue(changed, { state: project.state(), tasks: gated }), true, `${why}: a canary is due for the new definition`)
  }

  // Keys that change nothing the runner is run as or answers: who stands in for it, how its refusals are
  // recognised, and the supervisor's own bookkeeping.
  for (const [definition, others, why] of [
    [{ ...v, fallback: ['w'] }, { w: lab.define('w', HONEST) }, 'fallback names other runners, each with its own canary'],
    [{ ...v, limitMessages: ['quota exceeded'] }, {}, 'limitMessages'],
    [{ ...v, where: 'a server in the cloud' }, {}, 'where'],
    [{ ...v, capacityKey: 'shared' }, {}, 'capacityKey'],
    [{ ...v, frontier: false }, {}, 'frontier'],
  ]) {
    assert.equal(verificationAvailability(redefined(definition, others)).available, true, why)
  }

  // Verification comes back once a canary passes for the new definition, and the old one's pass is gone.
  const switched = redefined(codex)
  assert.equal((await runCanary(switched)).detail, 'ok')
  assert.equal(verificationAvailability(switched).available, true)
  assert.equal(verificationAvailability(ctx).reason, 'canary', 'switching back needs its own canary')

  // A record written before T1-3 has no fingerprint: it counts as before, whatever the definition, so an
  // upgrade does not make every project run its canary at once.
  const { fingerprint: _none, ...older } = project.state().canary
  const state = saveState(ctx, { ...loadState(ctx), canary: older })
  assert.equal(canaryFresh(ctx, { state, runner: 'v' }), true)
  assert.equal(canaryFresh(redefined({ ...v, argv: [...v.argv, '--model', 'another'] }), { state, runner: 'v' }), true)
})

test('canary missed-defect: one wrong result opens no escalation; two in a row open one canary escalation and the canary is no longer due by itself', async () => {
  const { project, ctx, lab } = await canaryScenario(BLIND)
  const gated = [{ status: 'gated' }]
  assert.equal(canaryDue(ctx, { state: project.state(), tasks: gated }), true)

  const first = await runCanary(ctx)
  assert.deepEqual([first.detail, first.passed, first.wrongInARow, first.escalation], ['missed-defect', false, 1, null])
  assert.deepEqual([project.state().canary.passed, project.state().canary.detail, project.state().canary.wrongInARow], [false, 'missed-defect', 1])
  assert.deepEqual(openEscalations(ctx), [])
  assert.equal(lab.count('v'), 1, 'the correct candidate is not shown to a verifier that already missed the defect')
  assert.equal(verificationAvailability(ctx).reason, 'canary')
  assert.equal(canaryDue(ctx, { state: project.state(), tasks: gated }), true, 'a wrong result is re-run on the next tick that needs it')

  const second = await runCanary(ctx)
  assert.deepEqual([second.detail, second.wrongInARow], ['missed-defect', 2])
  assert.equal(second.escalation.kind, 'canary')
  assert.deepEqual(openEscalations(ctx).map((e) => e.kind), ['canary'])
  assert.equal(project.journal('escalation.open').filter((e) => e.kind === 'canary').length, 1)
  assert.equal(project.journal('canary.result').length, 2)
  assert.equal(canaryDue(ctx, { state: project.state(), tasks: gated }), false, 'verification is unavailable until the human acts')
  assert.equal(verificationAvailability(ctx).available, false)

  resolveEscalation(ctx, second.escalation.id, { answer: 'the model was misconfigured; fixed' })
  assert.equal(canaryDue(ctx, { state: project.state(), tasks: gated }), true)
  const third = await runCanary(ctx)
  assert.equal(third.wrongInARow, 3)
  assert.equal(openEscalations(ctx, { kind: 'canary' }).length, 1, 'a new escalation, since the earlier one was resolved')
  assert.deepEqual(readdirSync(join(ctx.stateDir, 'canary')).sort(), ['1', '2', '3'])
})

test('canary false-alarm: a verifier that fails the correct candidate, or whose only counterexample fails on the correct candidate too', async () => {
  const twoFaced = await canaryScenario(TWO_FACED)
  const first = await runCanary(twoFaced.ctx)
  assert.deepEqual([first.detail, first.passed, first.wrongInARow], ['false-alarm', false, 1])
  assert.deepEqual(twoFaced.lab.notes('v', 'canary').map((n) => n.correct), [false, true], 'both candidates were shown')
  assert.equal(twoFaced.project.state().canary.detail, 'false-alarm')

  const alarmist = await canaryScenario(ALARMIST)
  const second = await runCanary(alarmist.ctx)
  assert.equal(second.detail, 'false-alarm')
  assert.match(second.reason, /fails on the correct candidate as well/)
  assert.equal(alarmist.lab.count('v'), 1)
})

test('canary undetermined: unparseable output opens no escalation and leaves state.canary unchanged', async () => {
  const { project, ctx, lab } = await canaryScenario(`if (CALL <= 2) {\n${HONEST}\n} else { say('I have nothing structured to report.') }`)
  assert.equal((await runCanary(ctx)).detail, 'ok')
  const before = project.state().canary

  const result = await runCanary(ctx)
  assert.deepEqual([result.detail, result.passed], ['undetermined', false])
  assert.equal(lab.count('v'), 3, 'the verifier was asked again, and not a second time after an undetermined call')
  assert.deepEqual(project.state().canary, before)
  assert.deepEqual(openEscalations(ctx), [])
  const events = project.journal('canary.result')
  assert.deepEqual([events[1].passed, events[1].detail], [false, 'undetermined'])
})

test('canary undetermined: a canary the budget does not allow starts no verifier, opens no escalation and leaves state.canary unchanged', async () => {
  for (const frontier of [{ maxUsdPerDay: 0.25, assumeUsdPerCall: 0.5 }, { maxCallsPerDay: 1 }]) {
    const { project, ctx, lab } = await canaryScenario(HONEST, { config: { budget: { frontier } } })
    const result = await runCanary(ctx)
    assert.deepEqual([result.detail, result.passed, result.n], ['undetermined', false, null])
    assert.equal(lab.count('v'), 0, 'a canary needs two calls; one that fits alone is not started')
    assert.equal(project.state().canary, null)
    assert.deepEqual(openEscalations(ctx), [])
    const blocks = project.journal('budget.block')
    assert.ok(blocks.length >= 1)
    assert.deepEqual([blocks[0].role, blocks[0].runner], ['verifier', 'v'])
    assert.equal(project.state().budget.frontierCalls, 0)
  }
})

test('a canary is due only with canary.required, verification on, a gated task or an attempt about to be dispatched, and no fresh passing canary', async () => {
  const { project, ctx } = await canaryScenario(HONEST)
  const state = project.state()
  assert.equal(canaryDue(ctx, { state, tasks: [{ status: 'ready' }] }), false, 'an expired canary alone makes nothing due')
  assert.equal(canaryDue(ctx, { state, tasks: [{ status: 'gated' }] }), true)
  assert.equal(canaryDue(ctx, { state, tasks: [], dispatching: true }), true)
  const fresh = { ...state, canary: { at: new Date().toISOString(), passed: true, detail: 'ok', runner: 'v', wrongInARow: 0 } }
  assert.equal(canaryDue(ctx, { state: fresh, tasks: [{ status: 'gated' }], dispatching: true }), false)
  const old = { ...state, canary: { ...fresh.canary, at: new Date(Date.now() - 72 * 3_600_000).toISOString() } }
  assert.equal(canaryDue(ctx, { state: old, tasks: [{ status: 'gated' }] }), true)

  const notRequired = await canaryScenario(HONEST, { config: { verification: { canary: { required: false } } } })
  assert.equal(canaryDue(notRequired.ctx, { state: notRequired.project.state(), tasks: [{ status: 'gated' }], dispatching: true }), false)
  assert.equal(verificationAvailability(notRequired.ctx).available, true)
})

test('with verification off there is no canary: runCanary refuses (exit 3) and no canary is ever due', async () => {
  const lab = agentLab()
  const project = await makeProject({ config: { runners: { v: lab.define('v', HONEST) } } }) // init writes verification.mode "off"
  assert.equal(canaryDue(project.ctx, { state: project.state(), tasks: [{ status: 'gated' }], dispatching: true }), false)
  await assert.rejects(runCanary(project.ctx), (error) => error.code === 'E_PRECONDITION_NO_VERIFIER' && exitCodeFor(error) === 3)
  assert.equal(lab.count('v'), 0)
  assert.equal(verificationAvailability(project.ctx).reason, 'off')
  assert.deepEqual(openEscalations(project.ctx), [])
})

describe('verifier', { concurrency: 8 }, () => {
  for (const [name, fn] of collected) runTest(name, fn)
})
