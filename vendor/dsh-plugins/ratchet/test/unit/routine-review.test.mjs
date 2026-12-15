// Section 7.4: the routine reviewer for small changes, sampled review, a canary per reviewer runner, the
// review time on verify.result, and the reviewMinutes metric of section 10.
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { validateConfig } from '../../src/config.mjs'
import { addFlags, loadTask } from '../../src/ledger.mjs'
import { reviewTime, windowCounts } from '../../src/metrics.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import {
  canaryDue, canaryFresh, canaryRecord, isRoutine, reviewerRunners, runCanary, sampledForReview, verificationAvailability, verifyCandidate,
} from '../../src/verifier.mjs'
import { cleanup as cleanupTickProjects, startProject } from '../helpers/unit-tick.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'
import { agentLab, cleanupLabs } from '../helpers/unit-roles.mjs'

after(() => {
  cleanup()
  cleanupLabs()
  cleanupTickProjects()
})

const js = JSON.stringify
const PASS = { verdict: 'pass', counterexamples: [], ambiguities: [] }
const passing = `note('reviewed', { task: TASK_ID, attempt: ATTEMPT })\nout('verdict', ${js(PASS)})`

/**
 * A project with the verifier `v` and the routine reviewer `r`, a running task and a candidate that
 * changes `lines` lines of src/value.txt (each one line removed and one added: 2 per line).
 */
async function scenario({ config = {}, lines = 1, bodies = {} } = {}) {
  const lab = agentLab()
  const merged = {
    roles: { verifier: 'v' },
    runners: { v: lab.define('v', bodies.v ?? passing), r: lab.define('r', bodies.r ?? passing) },
    monitor: { pollSeconds: 0.05, killGraceSeconds: 1 },
    ...config,
    verification: { mode: 'required', timeoutSec: 30, canary: { required: false }, routine: { runner: 'r', maxLines: 10 }, ...config.verification },
  }
  const files = { 'src/value.txt': Array.from({ length: 20 }, (_, i) => `old ${i}`).join('\n') + '\n', 'test/check.sh': 'exit 1\n' }
  const project = await makeProject({ files, config: merged })
  const { ctx } = project
  const task = project.task({ id: 'A', title: 'make the value new', goal: 'the value file says new', acceptance: ['src/value.txt says new'] }, { status: 'running' })
  const content = Array.from({ length: 20 }, (_, i) => (i < lines ? `new ${i}` : `old ${i}`)).join('\n') + '\n'
  const { commit: candidate } = await ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { 'src/value.txt': content }, message: 'candidate' })
  const verify = (options = {}) => verifyCandidate(ctx, { task: loadTask(ctx, 'A'), attempt: 1, candidate, contractBase: project.head, ...options })
  return { project, ctx, lab, task, candidate, verify }
}

test('7.4 a routine change goes to the routine reviewer; verify.result names the runner and its run time', async () => {
  const s = await scenario({ lines: 2 })
  const result = await s.verify()
  assert.equal(result.decision, 'verified')
  assert.equal(result.runner, 'r')
  assert.equal(s.lab.count('r'), 1, 'the routine reviewer was asked')
  assert.equal(s.lab.count('v'), 0, 'the verifier was not')
  const [event] = s.project.journal('verify.result')
  assert.equal(event.runner, 'r')
  assert.equal(event.routine, true)
  assert.equal(typeof event.ms, 'number')
  assert.ok(event.ms > 0, `the review time is journaled: ${event.ms}`)
  assert.equal(s.project.readState('evidence', 'A', '1', 'verify.json').runner, 'r')
  // Same prompt template whichever runner reviews.
  assert.match(s.lab.given('r')[0].prompt, /make the value new/)
})

test('7.4 a change larger than routine.maxLines, or a task with an objection, goes to the verifier', async () => {
  const large = await scenario({ lines: 6 })
  assert.equal((await large.verify()).runner, 'v', '12 changed lines are more than 10')
  assert.equal(large.lab.count('r'), 0)
  assert.equal(large.project.journal('verify.result')[0].routine, undefined)

  const flagged = await scenario({ lines: 1 })
  addFlags(flagged.ctx, 'A', ['objection'])
  assert.equal((await flagged.verify()).runner, 'v')
  assert.equal(flagged.lab.count('r'), 0)
})

test('7.4 isRoutine: small, and no verify-fail, verifier check or objection on the task', () => {
  const task = (over = {}) => ({ verifyRounds: 0, flags: [], attempts: [], extraChecks: [], ...over })
  assert.equal(isRoutine(task(), 150, 150), true)
  assert.equal(isRoutine(task(), 151, 150), false)
  assert.equal(isRoutine(task({ verifyRounds: 1 }), 1, 150), false)
  assert.equal(isRoutine(task({ flags: ['objection'] }), 1, 150), false)
  assert.equal(isRoutine(task({ attempts: [{ outcome: 'verify-fail' }] }), 1, 150), false)
  assert.equal(isRoutine(task({ extraChecks: [{ id: 'V1', origin: 'verifier' }] }), 1, 150), false)
  assert.equal(isRoutine(task({ extraChecks: [{ id: 'X1', origin: 'human' }], flags: ['strays'] }), 1, 150), true)
})

test('7.4 the routine reviewer without a fresh canary is not used: the change goes to the verifier', async () => {
  const s = await scenario({ lines: 1, config: { verification: { canary: { required: true, maxAgeHours: 24 } } } })
  saveState(s.ctx, { ...loadState(s.ctx), canary: { at: new Date().toISOString(), passed: true, detail: 'ok', runner: 'v', wrongInARow: 0 } })
  assert.equal(verificationAvailability(s.ctx, { runner: 'r' }).reason, 'canary')
  assert.equal(verificationAvailability(s.ctx).available, true, 'the verifier itself is available')
  const result = await s.verify()
  assert.equal(result.runner, 'v')
  assert.equal(s.lab.count('r'), 0)
  assert.equal(s.project.journal('verify.result')[0].runner, 'v')
})

test('7.4 sampled review: an undrawn routine change proceeds unreviewed with the flag unverified, and a rerun decides the same', async () => {
  const s = await scenario({ lines: 1, config: { verification: { sample: 1e-9 } } })
  const first = await s.verify()
  assert.deepEqual([first.decision, first.proceed, first.ran, first.outcome], ['unsampled', true, false, null])
  assert.deepEqual(first.flags, ['unverified'])
  const second = await s.verify()
  assert.equal(second.decision, 'unsampled', 'deterministic per task and attempt')
  assert.equal(s.lab.count('r') + s.lab.count('v'), 0, 'no reviewer was asked')
  const events = s.project.journal('verify.result')
  assert.deepEqual(events.map((event) => [event.decision, event.ran, event.runner, event.ms]), [['unsampled', false, null, 0], ['unsampled', false, null, 0]])
  const counts = windowCounts({ tasks: [], events })
  assert.equal(counts.verifier.unsampled, 2)
  assert.equal(counts.verifier.unavailable, 0, 'an undrawn change is not an unavailable verifier')

  // A large change is always reviewed, whatever the sample.
  const large = await scenario({ lines: 8, config: { verification: { sample: 1e-9 } } })
  assert.equal((await large.verify()).decision, 'verified')
  assert.equal(large.lab.count('v'), 1)
})

test('7.4 sampling without a routine runner sends the drawn routine changes to the verifier', async () => {
  const s = await scenario({ lines: 1, config: { verification: { routine: { runner: null, maxLines: 10 }, sample: 0.999999 } } })
  const result = await s.verify()
  assert.equal(result.decision, 'verified')
  assert.equal(result.runner, 'v')
  assert.equal(s.project.journal('verify.result')[0].routine, true)
})

test('7.4 sampledForReview is a pure function of task and attempt with about the configured share', () => {
  assert.equal(sampledForReview('T0001', 1, 1), true)
  assert.equal(sampledForReview('T0001', 3, 0.5), sampledForReview('T0001', 3, 0.5))
  let drawn = 0
  for (let i = 0; i < 2000; i += 1) if (sampledForReview(`T${String(i).padStart(4, '0')}`, 1 + (i % 3), 0.3)) drawn += 1
  assert.ok(drawn > 500 && drawn < 700, `about 30% of 2000: ${drawn}`)
})

test('7.4 a review that reaches verification.timeoutSec is undetermined, with its run time journaled', async () => {
  const s = await scenario({ lines: 1, bodies: { r: `await sleep(10000)\nout('verdict', ${js(PASS)})` }, config: { verification: { timeoutSec: 1 } } })
  const result = await s.verify()
  assert.equal(result.decision, 'undetermined')
  assert.equal(result.outcome, 'verify-held')
  const [event] = s.project.journal('verify.result')
  assert.equal(event.runner, 'r')
  assert.ok(event.ms >= 900, `the time until the kill: ${event.ms}`)
})

const CANARY_VIOLATION = 'RATCHET-VIOLATION: input clamp(5,0,3); expected 3; observed 5'
const CANARY_PROBE = {
  title: 'the upper bound',
  acceptance: 2,
  cmd: `${js(process.execPath)} canary-probe.mjs`,
  timeoutSec: 20,
  files: { 'canary-probe.mjs': `import { clamp } from './clamp.mjs'\nif (clamp(5, 0, 3) !== 3) {\n  console.log(${js(CANARY_VIOLATION)})\n  process.exitCode = 1\n}\n` },
}
const HONEST = `const correct = fs.readFileSync('clamp.mjs', 'utf8').includes('Math.min')\nout('verdict', correct ? ${js(PASS)} : ${js({ verdict: 'fail', counterexamples: [CANARY_PROBE], ambiguities: [] })})`

test('7.4 every reviewer runner has its own canary: the verifier first, then the routine reviewer', async () => {
  const s = await scenario({ bodies: { v: HONEST, r: HONEST }, config: { verification: { canary: { required: true, maxAgeHours: 24 } } } })
  const { ctx } = s
  assert.deepEqual(reviewerRunners(ctx), ['v', 'r'])
  assert.equal(canaryDue(ctx, { state: loadState(ctx), dispatching: true }), true)
  const first = await runCanary(ctx)
  assert.deepEqual([first.runner, first.detail], ['v', 'ok'])
  let state = loadState(ctx)
  assert.equal(state.canary.runner, 'v')
  assert.equal(state.canaries, undefined)
  assert.equal(canaryDue(ctx, { state, dispatching: true }), true, 'the routine reviewer has no canary yet')
  const second = await runCanary(ctx)
  assert.deepEqual([second.runner, second.detail], ['r', 'ok'])
  state = loadState(ctx)
  assert.equal(state.canary.runner, 'v', 'the verifier\'s record is untouched')
  assert.equal(state.canaries.r.passed, true)
  assert.equal(canaryRecord(ctx, state, 'r').runner, 'r')
  assert.equal(canaryFresh(ctx, { state, runner: 'r' }), true)
  assert.equal(canaryDue(ctx, { state, dispatching: true }), false)
  assert.equal(verificationAvailability(ctx, { state, runner: 'r' }).available, true)
  assert.deepEqual(s.project.journal('canary.result').map((event) => event.runner), ['v', 'r'])
})

test('10 reviewTime: median and total minutes of the reviews that ran, in the window', () => {
  const at = (minutes) => new Date(Date.UTC(2026, 10, 16, 0, minutes)).toISOString()
  const events = [
    { ts: at(1), type: 'verify.result', ran: true, ms: 60000 },
    { ts: at(2), type: 'verify.result', ran: true, ms: 180000 },
    { ts: at(3), type: 'verify.result', ran: false, ms: 0 },
    { ts: at(4), type: 'verify.result', ran: true, ms: 120000 },
    { ts: at(5), type: 'attempt.end', ms: 999999 },
  ]
  assert.deepEqual(reviewTime(events), { reviews: 3, median: 2, total: 6 })
  assert.deepEqual(reviewTime(events, { since: Date.parse(at(2)) }), { reviews: 2, median: 2.5, total: 5 })
  assert.deepEqual(reviewTime([]), { reviews: 0, median: null, total: 0 })
})

test('4 config: the routine runner must be defined, sample is in (0, 1]', () => {
  const base = { version: 1, roles: { worker: ['w'], verifier: 'v' }, runners: { w: { preset: 'command', argv: ['x'], format: 'text' }, v: { preset: 'command', argv: ['x'], format: 'text' } } }
  const config = validateConfig(base)
  assert.deepEqual(config.verification.routine, { runner: null, maxLines: 150 })
  assert.equal(config.verification.sample, 1)
  assert.equal(validateConfig({ ...base, verification: { routine: { runner: 'v' }, sample: 0.25 } }).verification.routine.runner, 'v')
  const refused = (verification, pattern) => assert.throws(() => validateConfig({ ...base, verification }), (error) => error.code === 'E_CONFIG' && pattern.test(error.message))
  refused({ routine: { runner: 'nobody' } }, /verification\.routine\.runner: names runner "nobody"/)
  refused({ sample: 0 }, /verification\.sample/)
  refused({ sample: 1.5 }, /verification\.sample/)
  refused({ routine: { maxLines: -1 } }, /verification\.routine\.maxLines/)
})

test('7.4 in a tick: an undrawn routine change is accepted with the flag unverified and nobody reviews it', async () => {
  const project = await startProject({
    agents: { w: "write('src/fix.txt', 'fixed\\n')", v: `bump('reviews')\nout('verdict', ${js(PASS)})` },
    config: { roles: { worker: ['w'], verifier: 'v' }, verification: { mode: 'required', canary: { required: false }, sample: 1e-9 } },
  })
  await project.addTask()
  assert.equal(await project.tick(), 0, project.logs.join('\n'))
  const task = project.task('fix')
  assert.equal(task.status, 'accepted')
  assert.ok(task.flags.includes('unverified'))
  assert.equal(project.counter('v', 'reviews'), 0)
  assert.deepEqual(project.events('verify.result').map((event) => event.decision), ['unsampled'])
})
