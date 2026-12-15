import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test as runTest } from 'node:test'
import { loadEscalation, openEscalation, openEscalations, resolveEscalation } from '../../src/escalations.mjs'
import {
  HOLD_KINDS, PROBE_TASK_ID, applyResume, capGatedTask, evaluateHolds, hasHold, holdsActive, noteRoleResult, probeInfra, refreshHolds, roleCapReached,
  roleCapped, roleRetryLimit,
} from '../../src/holds.mjs'
import { loadTask, transitionTask } from '../../src/ledger.mjs'
import { baselineKey } from '../../src/regression.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'
import { agentLab, cleanupLabs, notified, notifyTo } from '../helpers/unit-roles.mjs'

after(() => {
  cleanup()
  cleanupLabs()
})

const collected = []
const test = (name, fn) => collected.push([name, fn])

const kinds = (holds) => holds.map((hold) => hold.kind)
const VERIFIER = { roles: { verifier: 'v' }, runners: { v: { preset: 'command', format: 'text', argv: ['true'] } }, verification: { mode: 'required', canary: { required: false } } }

/** Put a task into a status the tests need, without running anything. */
function taskIn(project, id, status) {
  const task = project.task({ id }, { status: 'running' })
  return status === 'running' ? task : transitionTask(project.ctx, task.id, status, { reason: 'test' })
}

/** Change the stored state and return the document the supervisor would hold in memory. */
function withState(project, change) {
  const state = loadState(project.ctx)
  change(state)
  return saveState(project.ctx, state)
}

/** A project whose notify.cmd records every call. */
async function notifying(config = {}) {
  const lab = agentLab()
  const log = join(lab.dir, 'notify.log')
  const project = await makeProject({ config: { notify: { cmd: notifyTo(log) }, ...config } })
  return { project, ctx: project.ctx, log, lab }
}

const unacceptableBaseline = (ctx, over = {}) => ({
  state: 'fail', exitCode: 1, passCount: null, passed: null, failed: null, at: ctx.clock.iso(), format: 'exit', key: baselineKey(ctx.config), run: 'fail', setup: 'skipped',
  detail: 'the regression command failed (exit code 1)', ...over,
})

// ---------------------------------------------------------------------------------------------
// The table of section 9.3
// ---------------------------------------------------------------------------------------------

test('the holds are exactly those of the table', () => {
  assert.deepEqual([...HOLD_KINDS].sort(), ['audit', 'baseline', 'escalations', 'goal-met', 'infra', 'integration-checked-out', 'no-progress', 'review-queue', 'verification'])
})

test('a project on which nothing happened has no hold', async () => {
  const project = await makeProject()
  assert.deepEqual(await evaluateHolds(project.ctx, { state: project.state() }), [])
  const refreshed = await refreshHolds(project.ctx)
  assert.deepEqual([refreshed.holds, refreshed.active, refreshed.set, refreshed.cleared], [[], false, [], []])
  assert.equal(holdsActive(project.state()), false)
  assert.deepEqual(project.journal('hold'), [])
})

test('review-queue: tasks in accepted above humanQueue.maxAwaitingReview, and only above', async () => {
  const project = await makeProject({ config: { humanQueue: { onFull: 'hold', maxAwaitingReview: 1 } } })
  taskIn(project, 'A', 'accepted')
  assert.deepEqual(kinds(await evaluateHolds(project.ctx, { state: project.state() })), [], 'at the limit is not above it')
  taskIn(project, 'B', 'accepted')
  const [hold] = await evaluateHolds(project.ctx, { state: project.state() })
  assert.equal(hold.kind, 'review-queue')
  assert.match(hold.reason, /2 accepted tasks/)
})

test('escalations: open escalations above humanQueue.maxOpenEscalations; resolved ones do not count', async () => {
  const project = await makeProject({ config: { humanQueue: { onFull: 'hold', maxOpenEscalations: 1 } } })
  const { ctx } = project
  const ask = () => openEscalation(ctx, { kind: 'task-blocked', taskId: null, question: 'q' })
  await ask()
  assert.deepEqual(kinds(await evaluateHolds(ctx, { state: project.state() })), [])
  const second = await ask()
  assert.deepEqual(kinds(await evaluateHolds(ctx, { state: project.state() })), ['escalations'])
  resolveEscalation(ctx, second.id, { answer: 'done' })
  assert.deepEqual(kinds(await evaluateHolds(ctx, { state: project.state() })), [])
})

test('no-progress: failedAttemptsSinceProgress at progress.noProgressFailedAttempts', async () => {
  const project = await makeProject({ config: { progress: { onNoProgress: 'hold', noProgressFailedAttempts: 3 } } })
  assert.deepEqual(kinds(await evaluateHolds(project.ctx, { state: withState(project, (s) => { s.failedAttemptsSinceProgress = 2 }) })), [])
  assert.deepEqual(kinds(await evaluateHolds(project.ctx, { state: withState(project, (s) => { s.failedAttemptsSinceProgress = 3 }) })), ['no-progress'])
})

test('audit: an open audit escalation that reports a critical finding, and no other audit escalation', async () => {
  const project = await makeProject({ config: { audit: { onCritical: 'hold' } } })
  const { ctx } = project
  await openEscalation(ctx, { kind: 'audit', taskId: null, question: 'a bare escalate verdict', context: { critical: false } })
  await openEscalation(ctx, { kind: 'audit', taskId: null, question: 'the role retry cap', context: { roleRetryCap: 'audit' } })
  assert.deepEqual(kinds(await evaluateHolds(ctx, { state: project.state() })), [])
  const critical = await openEscalation(ctx, { kind: 'audit', taskId: null, question: 'a critical finding', context: { critical: true } })
  const [hold] = await evaluateHolds(ctx, { state: project.state() })
  assert.equal(hold.kind, 'audit')
  assert.ok(hold.reason.includes(critical.id))
  resolveEscalation(ctx, critical.id, { answer: 'known' })
  assert.deepEqual(kinds(await evaluateHolds(ctx, { state: project.state() })), [], 'the hold goes when the human resolves that escalation')
})

test('goal-met: state.goalMet is set', async () => {
  const project = await makeProject()
  const state = withState(project, (s) => { s.goalMet = { at: project.ctx.clock.iso(), commit: project.head } })
  const [hold] = await evaluateHolds(project.ctx, { state })
  assert.equal(hold.kind, 'goal-met')
  assert.ok(hold.reason.includes(project.head))
})

test('verification: gated tasks above humanQueue.maxAwaitingReview under mode "required" only', async () => {
  const required = await makeProject({ config: { ...VERIFIER, humanQueue: { onFull: 'hold', maxAwaitingReview: 1 } } })
  taskIn(required, 'A', 'gated')
  assert.deepEqual(kinds(await evaluateHolds(required.ctx, { state: required.state() })), [])
  taskIn(required, 'B', 'gated')
  assert.deepEqual(kinds(await evaluateHolds(required.ctx, { state: required.state() })), ['verification'])

  const advisory = await makeProject({ config: { ...VERIFIER, verification: { mode: 'advisory', canary: { required: false } }, humanQueue: { onFull: 'hold', maxAwaitingReview: 0 } } })
  taskIn(advisory, 'A', 'gated')
  assert.deepEqual(kinds(await evaluateHolds(advisory.ctx, { state: advisory.state() })), [])
})

test('baseline: the cached baseline of the integration tip does not allow dispatch', async () => {
  const project = await makeProject({ config: { project: { regression: { cmd: 'sh test/suite.sh' } } } })
  const { ctx } = project
  const failing = withState(project, (s) => { s.baselines = { [project.head]: unacceptableBaseline(ctx) } })
  const [hold] = await evaluateHolds(ctx, { state: failing })
  assert.equal(hold.kind, 'baseline')
  assert.ok(hold.reason.includes(project.head))
  assert.match(hold.reason, /fail/)

  const passing = withState(project, (s) => { s.baselines = { [project.head]: unacceptableBaseline(ctx, { state: 'pass' }) } })
  assert.deepEqual(kinds(await evaluateHolds(ctx, { state: passing })), [])
  const undetermined = withState(project, (s) => { s.baselines = { [project.head]: unacceptableBaseline(ctx, { state: 'undetermined', format: 'tap' }) } })
  assert.deepEqual(kinds(await evaluateHolds(ctx, { state: undetermined })), ['baseline'], 'undetermined holds under every format')
  const tapFail = withState(project, (s) => { s.baselines = { [project.head]: unacceptableBaseline(ctx, { format: 'tap' }) } })
  assert.deepEqual(kinds(await evaluateHolds(ctx, { state: tapFail })), [], 'a failing tap baseline allows dispatch')
  const otherTip = withState(project, (s) => { s.baselines = { ['f'.repeat(40)]: unacceptableBaseline(ctx) } })
  assert.deepEqual(kinds(await evaluateHolds(ctx, { state: otherTip })), [], 'only the baseline of the tip counts')
  const otherConfig = withState(project, (s) => { s.baselines = { [project.head]: unacceptableBaseline(ctx, { key: 'measured-with-another-command' }) } })
  assert.deepEqual(kinds(await evaluateHolds(ctx, { state: otherConfig })), [], 'a baseline measured under another configuration is not this one')
})

test('infra: two consecutive infra outcomes with cause runner or setup', async () => {
  const project = await makeProject()
  assert.deepEqual(kinds(await evaluateHolds(project.ctx, { state: withState(project, (s) => { s.consecutiveInfra = 1 }) })), [])
  assert.deepEqual(kinds(await evaluateHolds(project.ctx, { state: withState(project, (s) => { s.consecutiveInfra = 2 }) })), ['infra'])
})

test('integration-checked-out: the integration branch is checked out in a worktree, and clears when it no longer is', async () => {
  const project = await makeProject()
  const { ctx } = project
  const worktree = join(project.root, 'checked out')
  project.git('worktree', 'add', '-q', worktree, 'ratchet/integration')
  const set = await refreshHolds(ctx)
  assert.deepEqual(set.set, ['integration-checked-out'])
  assert.match(set.holds[0].reason, /ratchet\/integration is checked out in/)
  assert.ok(project.journal('hold').some((e) => e.kind === 'integration-checked-out'))

  project.git('worktree', 'remove', '--force', worktree)
  const cleared = await refreshHolds(ctx)
  assert.deepEqual(cleared.cleared, ['integration-checked-out'])
  assert.deepEqual(project.state().holds, [])
  assert.ok(project.journal('hold.cleared').some((e) => e.kind === 'integration-checked-out'))
})

test('several holds at once are reported in the order of the table', async () => {
  const project = await makeProject({ config: { humanQueue: { onFull: 'hold', maxAwaitingReview: 0, maxOpenEscalations: 0 } } })
  taskIn(project, 'A', 'accepted')
  await openEscalation(project.ctx, { kind: 'sync', taskId: null, question: 'q' })
  const state = withState(project, (s) => {
    s.consecutiveInfra = 2
    s.goalMet = { at: project.ctx.clock.iso(), commit: project.head }
  })
  assert.deepEqual(kinds(await evaluateHolds(project.ctx, { state })), ['review-queue', 'escalations', 'goal-met', 'infra'])
})

// ---------------------------------------------------------------------------------------------
// Setting and clearing
// ---------------------------------------------------------------------------------------------

test('a hold that is first set is journaled, recorded in state.holds with kind, reason and since, and notified once however long it stays', async () => {
  const { project, ctx, log } = await notifying({ humanQueue: { onFull: 'hold', maxAwaitingReview: 0 } })
  taskIn(project, 'A', 'accepted')
  const state = loadState(ctx)

  const first = await refreshHolds(ctx, { state })
  assert.deepEqual(first.set, ['review-queue'])
  assert.equal(first.active, true)
  assert.equal(holdsActive(state), true, 'the caller\'s state document is kept in step')
  assert.equal(hasHold(state, 'review-queue'), true)
  const [hold] = project.state().holds
  assert.deepEqual(Object.keys(hold).sort(), ['kind', 'reason', 'since'])
  assert.equal(hold.kind, 'review-queue')
  assert.ok(!Number.isNaN(Date.parse(hold.since)))
  assert.equal(ctx.integrity.verify().ok, true)

  taskIn(project, 'B', 'accepted') // the reason changes, the hold does not
  for (let i = 0; i < 3; i += 1) {
    const again = await refreshHolds(ctx, { state })
    assert.deepEqual([again.set, again.cleared], [[], []])
  }
  assert.equal(project.journal('hold').length, 1, 'journaled once')
  assert.deepEqual(project.journal('hold')[0].kind, 'review-queue')
  const calls = notified(log)
  assert.equal(calls.length, 1, 'notify.cmd runs exactly once for a hold that stays set')
  assert.equal(calls[0].event, 'hold')
  // Section 10.1: notifications are in plain words.
  assert.match(calls[0].message, /the operator review queue is full/)
  assert.equal(project.state().holds[0].since, hold.since, 'since is kept while the hold persists')
  assert.match(project.state().holds[0].reason, /2 accepted tasks/, 'the reason follows the facts')
  assert.deepEqual(openEscalations(ctx), [], 'review-queue opens no escalation')
})

test('a hold whose condition is gone is cleared with hold.cleared; set again later, it is journaled and notified again', async () => {
  const { project, ctx, log } = await notifying({ humanQueue: { onFull: 'hold', maxAwaitingReview: 0 } })
  taskIn(project, 'A', 'accepted')
  await refreshHolds(ctx)
  transitionTask(ctx, 'A', 'merged', { reason: 'ack' })
  const cleared = await refreshHolds(ctx)
  assert.deepEqual(cleared.cleared, ['review-queue'])
  assert.equal(cleared.active, false)
  assert.deepEqual(project.state().holds, [])
  assert.deepEqual(project.journal('hold.cleared').map((e) => e.kind), ['review-queue'])

  taskIn(project, 'B', 'accepted')
  await refreshHolds(ctx)
  assert.equal(project.journal('hold').length, 2)
  assert.equal(notified(log).length, 2)
})

test('no-progress opens one escalation of the same kind, notified once with the hold; when the counter is reset the hold clears and that escalation is resolved', async () => {
  const { project, ctx, log } = await notifying({ progress: { onNoProgress: 'hold', noProgressFailedAttempts: 2 } })
  const state = withState(project, (s) => { s.failedAttemptsSinceProgress = 2 })
  const set = await refreshHolds(ctx, { state })
  assert.deepEqual(set.set, ['no-progress'])
  assert.equal(set.opened.length, 1)
  const [escalation] = openEscalations(ctx, { kind: 'no-progress' })
  assert.equal(escalation.id, set.opened[0].id)
  assert.match(escalation.recommendation, /ratchet resume/)
  assert.equal(notified(log).length, 1, 'one notification for the hold and its escalation together')
  assert.ok(notified(log)[0].message.includes(escalation.id))

  await refreshHolds(ctx, { state })
  assert.equal(openEscalations(ctx, { kind: 'no-progress' }).length, 1, 'still one escalation')

  withState(project, (s) => applyResume(s, ctx.config)) // what `ratchet resume` does
  const cleared = await refreshHolds(ctx)
  assert.deepEqual(cleared.cleared, ['no-progress'])
  assert.equal(loadEscalation(ctx, escalation.id).status, 'resolved')
  assert.ok(project.journal('escalation.resolved').some((e) => e.id === escalation.id && e.kind === 'no-progress'))
  assert.equal(project.state().failedAttemptsSinceProgress, 0)
})

test('baseline opens one infra escalation carrying the output of the failing baseline, and resolves it when a later measurement is acceptable', async () => {
  const project = await makeProject({ config: { project: { regression: { cmd: 'sh test/suite.sh' } } } })
  const { ctx } = project
  const state = withState(project, (s) => { s.baselines = { [project.head]: unacceptableBaseline(ctx) } })
  const set = await refreshHolds(ctx, { state, baseline: { tail: 'BASELINE-OUTPUT-MARKER\n', detail: 'exit code 1' } })
  assert.deepEqual(set.set, ['baseline'])
  const infra = openEscalations(ctx, { kind: 'infra' })
  assert.equal(infra.length, 1)
  assert.ok(JSON.stringify(infra[0]).includes('BASELINE-OUTPUT-MARKER'), 'the escalation carries the regression output')
  assert.equal(infra[0].context.commit, project.head)

  await refreshHolds(ctx, { state, baseline: { tail: 'again\n' } })
  assert.equal(openEscalations(ctx, { kind: 'infra' }).length, 1)

  withState(project, (s) => { s.baselines = { [project.head]: unacceptableBaseline(ctx, { state: 'pass' }) } })
  const cleared = await refreshHolds(ctx)
  assert.deepEqual(cleared.cleared, ['baseline'])
  assert.deepEqual(openEscalations(ctx), [])
  assert.ok(project.journal('hold.cleared').some((e) => e.kind === 'baseline'))
})

test('the audit hold is set from the critical escalation without opening another, and clears when the human resolves it', async () => {
  const { project, ctx, log } = await notifying({ audit: { onCritical: 'hold' } })
  const critical = await openEscalation(ctx, { kind: 'audit', taskId: null, question: 'critical', context: { critical: true }, notify: false })
  const set = await refreshHolds(ctx)
  assert.deepEqual(set.set, ['audit'])
  assert.deepEqual(set.opened, [])
  assert.equal(openEscalations(ctx).length, 1)
  assert.equal(notified(log).length, 1)
  resolveEscalation(ctx, critical.id, { answer: 'accepted for now' })
  assert.deepEqual((await refreshHolds(ctx)).cleared, ['audit'])
  assert.ok(project.journal('hold.cleared').some((e) => e.kind === 'audit'))
})

// ---------------------------------------------------------------------------------------------
// The infra hold and its probe
// ---------------------------------------------------------------------------------------------

/** A project whose tier-0 worker runner is `runner`, with the infra hold already recorded. */
async function infraHeld(runner, config = {}) {
  const lab = agentLab()
  const project = await makeProject({
    config: { roles: { worker: ['w'] }, runners: { w: typeof runner === 'string' ? lab.define('w', runner) : runner }, monitor: { pollSeconds: 0.05, killGraceSeconds: 1 }, ...config },
  })
  const state = withState(project, (s) => { s.consecutiveInfra = 2 })
  const set = await refreshHolds(project.ctx, { state, probe: true })
  assert.deepEqual(set.set, ['infra'])
  assert.equal(set.probed, null, 'a hold that is only now set is not probed')
  return { project, ctx: project.ctx, state, lab }
}

test('infra opens one infra escalation; the probe clears the hold when setup passes and the tier-0 runner starts', async () => {
  const { project, ctx, state, lab } = await infraHeld("note('probe', { files: fs.readdirSync('.').sort(), taskFile: process.env.RATCHET_TASK_FILE ?? null })")
  const [escalation] = openEscalations(ctx, { kind: 'infra' })
  assert.ok(escalation, 'the hold has its escalation')
  assert.match(escalation.question, /runner or setup fault/)

  const unprobed = await refreshHolds(ctx, { state })
  assert.equal(unprobed.probed, null, 'no probe unless asked for (once per tick)')
  assert.equal(lab.count('w'), 0)
  assert.equal(hasHold(state, 'infra'), true)

  const probed = await refreshHolds(ctx, { state, probe: true })
  assert.equal(probed.probed.ok, true)
  assert.deepEqual(probed.cleared, ['infra'])
  assert.equal(state.consecutiveInfra, 0)
  assert.equal(project.state().consecutiveInfra, 0)
  assert.deepEqual(project.state().holds, [])
  assert.equal(loadEscalation(ctx, escalation.id).status, 'resolved', 'the hold\'s own escalation is resolved with it')
  assert.deepEqual(project.journal('hold.probe').map((e) => [e.kind, e.ok]), [['infra', true]])

  // The runner was started once, as a worker, in a scratch repository of integration, and nothing is left behind.
  const [given] = lab.given('w')
  assert.equal(lab.count('w'), 1)
  assert.deepEqual([given.role, given.task, given.attempt], ['worker', PROBE_TASK_ID, 0])
  assert.ok(given.cwd.startsWith(ctx.paths.scratchRoot()))
  assert.deepEqual(lab.notes('w', 'probe')[0].files, ['.git', 'src', 'test'])
  assert.deepEqual(readdirSync(ctx.paths.scratchRoot()), [])
  assert.deepEqual(readdirSync(ctx.paths.ioRoot()), [])
})

test('the probe does not pass while the runner cannot start, ends abnormally without doing anything, or setup fails; the hold stays, with one escalation', async () => {
  const cannotStart = await infraHeld({ preset: 'command', format: 'dsh-json', argv: ['/nonexistent-ratchet-test/no-such-agent'] })
  const first = await refreshHolds(cannotStart.ctx, { state: cannotStart.state, probe: true })
  assert.equal(first.probed.ok, false)
  assert.match(first.probed.detail, /did not start/)
  assert.deepEqual(first.cleared, [])
  assert.equal(cannotStart.project.state().consecutiveInfra, 2)
  assert.equal(hasHold(cannotStart.project.state(), 'infra'), true)
  assert.equal(openEscalations(cannotStart.ctx, { kind: 'infra' }).length, 1, 'still one escalation')
  assert.equal(cannotStart.project.journal('hold').length, 1)

  const abnormal = await infraHeld("fail('error', 'provider unavailable')")
  const second = await probeInfra(abnormal.ctx, { state: abnormal.state })
  assert.equal(second.ok, false)
  assert.match(second.detail, /ended abnormally without doing anything/)

  const setupFails = await infraHeld('', { project: { setup: { cmd: 'echo SETUP-BROKEN; exit 1' } } })
  const third = await probeInfra(setupFails.ctx, { state: setupFails.state })
  assert.equal(third.ok, false)
  assert.match(third.detail, /project\.setup did not pass/)
  assert.equal(setupFails.lab.count('w'), 0, 'the runner is not started when setup fails')
})

test('a probe of a frontier runner is charged to the budget, and a probe the budget blocks does not pass', async () => {
  const lab = agentLab()
  const project = await makeProject({
    config: { roles: { worker: ['w'] }, runners: { w: lab.define('w', '', { frontier: true }) }, budget: { frontier: { maxCallsPerDay: 1 } } },
  })
  const state = withState(project, (s) => { s.consecutiveInfra = 2 })
  const passed = await probeInfra(project.ctx, { state })
  assert.equal(passed.ok, true)
  assert.equal(project.state().budget.frontierCalls, 1)
  const blocked = await probeInfra(project.ctx, { state })
  assert.equal(blocked.ok, false)
  assert.match(blocked.detail, /budget/)
  assert.equal(lab.count('w'), 1)
  assert.ok(project.journal('budget.block').some((e) => e.role === 'worker' && e.runner === 'w'))
})

// ---------------------------------------------------------------------------------------------
// The role retry cap
// ---------------------------------------------------------------------------------------------

test('roleRetryLimit is limits.roleRetries and the cap is reached at that many failures in a row', async () => {
  const project = await makeProject({ config: { limits: { roleRetries: 3 } } })
  const { ctx } = project
  assert.equal(roleRetryLimit(ctx.config), 3)
  assert.deepEqual([2, 3, 4].map((n) => roleCapReached(ctx.config, n)), [false, true, true])
  assert.equal(roleCapped(ctx, project.state(), 'audit'), false)
  await assert.rejects(noteRoleResult(ctx, { role: 'verify', failed: true }), TypeError)
})

test('an undetermined audit is counted in roleFailures.audit; at limits.roleRetries the supervisor opens one audit escalation and restarts the interval', async () => {
  const { project, ctx, log } = await notifying({ limits: { roleRetries: 2 } })
  const state = withState(project, (s) => {
    s.activeTicksSinceAudit = 7
    s.acceptedSinceAudit = 6
  })

  const first = await noteRoleResult(ctx, { role: 'audit', failed: true, detail: 'no audit.json', n: 1, state })
  assert.deepEqual([first.failures, first.capped, first.escalation], [1, false, null])
  assert.equal(project.state().roleFailures.audit, 1)
  assert.equal(project.state().activeTicksSinceAudit, 7, 'below the cap the audit stays due and is retried')
  assert.deepEqual(openEscalations(ctx), [])

  const second = await noteRoleResult(ctx, { role: 'audit', failed: true, detail: 'no audit.json', n: 2, state })
  assert.deepEqual([second.failures, second.capped], [2, true])
  assert.equal(second.escalation.kind, 'audit')
  assert.equal(second.escalation.context.roleRetryCap, 'audit')
  assert.match(second.escalation.question, /2 times in a row/)
  assert.deepEqual([state.roleFailures.audit, state.activeTicksSinceAudit, state.acceptedSinceAudit], [2, 0, 0])
  assert.deepEqual([project.state().activeTicksSinceAudit, project.state().acceptedSinceAudit], [0, 0], 'due again only after the normal interval')
  assert.equal(roleCapped(ctx, state, 'audit'), true)
  assert.equal(notified(log).length, 1)
  assert.deepEqual(kinds(await evaluateHolds(ctx, { state })), [], 'the cap escalation adds no audit hold')

  const third = await noteRoleResult(ctx, { role: 'audit', failed: true, detail: 'again', n: 3, state })
  assert.equal(third.escalation, null, 'one escalation, not one per failure')
  assert.equal(openEscalations(ctx, { kind: 'audit' }).length, 1)

  const parsed = await noteRoleResult(ctx, { role: 'audit', failed: false, state })
  assert.deepEqual([parsed.failures, parsed.capped], [0, false])
  assert.equal(project.state().roleFailures.audit, 0)
  assert.equal(project.state().roleFailures.plan, 0)
})

test('the plan is counted separately and its cap opens a plan escalation', async () => {
  const project = await makeProject({ config: { limits: { roleRetries: 1 } } })
  const { ctx } = project
  const capped = await noteRoleResult(ctx, { role: 'plan', failed: true, detail: 'none of the 2 planned tasks passed the contract gate', n: 4 })
  assert.equal(capped.capped, true)
  assert.equal(capped.escalation.kind, 'plan')
  assert.match(capped.escalation.recommendation, /ratchet resume/)
  assert.deepEqual(project.state().roleFailures, { audit: 0, plan: 1 })
  assert.equal(roleCapped(ctx, project.state(), 'plan'), true)
  assert.equal(roleCapped(ctx, project.state(), 'audit'), false)
})

test('applyResume clears the no-progress counter and the role retry caps, and makes a capped audit due at once', async () => {
  const project = await makeProject({ config: { limits: { roleRetries: 2 }, audit: { everyTicks: 5, everyAccepted: 0 } } })
  const state = project.state()
  Object.assign(state, { failedAttemptsSinceProgress: 9, activeTicksSinceAudit: 1, roleFailures: { audit: 2, plan: 3 } })
  assert.equal(applyResume(state, project.ctx.config), state)
  assert.deepEqual([state.failedAttemptsSinceProgress, state.roleFailures, state.activeTicksSinceAudit], [0, { audit: 0, plan: 0 }, 5])

  const uncapped = project.state()
  Object.assign(uncapped, { activeTicksSinceAudit: 1, roleFailures: { audit: 1, plan: 0 } })
  applyResume(uncapped, project.ctx.config)
  assert.equal(uncapped.activeTicksSinceAudit, 1, 'an audit that was not capped keeps its interval')

  const byAccepted = await makeProject({ config: { limits: { roleRetries: 1 }, audit: { everyTicks: 0, everyAccepted: 4 } } })
  const other = byAccepted.state()
  Object.assign(other, { roleFailures: { audit: 1, plan: 0 } })
  applyResume(other, byAccepted.ctx.config)
  assert.equal(other.acceptedSinceAudit, 4)
})

test('capGatedTask: the gated task becomes blocked and one verify-disputed escalation is opened', async () => {
  const project = await makeProject()
  const { ctx } = project
  taskIn(project, 'G', 'gated')
  const escalation = { kind: 'verify-disputed', taskId: 'G', question: 'verification stayed undetermined', recommendation: 'decide', context: { reason: 'undetermined' } }
  const capped = await capGatedTask(ctx, { taskId: 'G', escalation })
  assert.equal(capped.task.status, 'blocked')
  assert.equal(loadTask(ctx, 'G').statusReason, 'verify-undetermined')
  assert.equal(capped.escalation.kind, 'verify-disputed')
  assert.deepEqual(openEscalations(ctx).map((e) => [e.kind, e.taskId]), [['verify-disputed', 'G']])
  assert.ok(project.journal('task.status').some((e) => e.taskId === 'G' && e.from === 'gated' && e.to === 'blocked'))

  // A first verification that is capped at once: the task is still running, and its attempt is recorded in the same write.
  taskIn(project, 'R', 'running')
  const running = await capGatedTask(ctx, { taskId: 'R', escalation: { ...escalation, taskId: 'R' }, reason: 'verify-disputed', change: (stored) => { stored.priority = 7 } })
  assert.deepEqual([running.task.status, running.task.statusReason, running.task.priority, running.task.lease], ['blocked', 'verify-disputed', 7, null])
})

describe('holds', { concurrency: 6 }, () => {
  for (const [name, fn] of collected) runTest(name, fn)
})
