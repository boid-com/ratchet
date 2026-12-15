// RR-9: a run that stops planning, or waits on its budget, says so and recovers by itself.
//
// A planner failed twice while the frontier provider was out, reached
// limits.roleRetries and opened its plan question. That question was answered ("resume planning"), but only
// `ratchet resume` cleared the count, so planning stayed off for 10 hours with nothing open while the queue
// drained, and `status` said "new work is not stopped". On 23 Nov the day's budget ran out; plans, audits and
// the canary were due, and refused, on every tick for 8 hours, and nothing said why the run stood still.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { after, test } from 'node:test'
import { auditDue } from '../../src/auditor.mjs'
import { budgetCondition, budgetStatus, chargeBudget, roleLimits } from '../../src/budget.mjs'
import { monoNow } from '../../src/clock.mjs'
import { createContext } from '../../src/context.mjs'
import { openEscalation, openEscalations, readEscalation, resolveEscalation } from '../../src/escalations.mjs'
import { evaluateConditions, noteRoleResult, roleCapped } from '../../src/holds.mjs'
import { transitionTask } from '../../src/ledger.mjs'
import { applyManagerAction, isTechnicalQuestion, technicalQuestions } from '../../src/manager.mjs'
import { planDue, planningBlocker, runPlan, splitsDue } from '../../src/planner.mjs'
import { progressHeadline, progressLines, progressReport } from '../../src/progress.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import { stalledSince } from '../../src/tick.mjs'
import { canaryDue } from '../../src/verifier.mjs'
import { cleanEnv, cleanup, makeProject } from '../helpers/unit-project.mjs'
import { cleanup as cleanupTicks, startProject } from '../helpers/unit-tick.mjs'
import { agentLab, cleanupLabs } from '../helpers/unit-roles.mjs'

after(() => {
  cleanup()
  cleanupLabs()
  cleanupTicks()
})

const js = JSON.stringify
const today = () => new Date().toISOString().slice(0, 10)

/** One plan.json task whose contract file `test/<name>.check.sh` requires `src/<name>.txt`. */
const planned = (name) => ({
  title: `add ${name}`, goal: `src/${name}.txt exists`, acceptance: [`src/${name}.txt exists`],
  check: { cmd: `sh test/${name}.check.sh`, timeoutSec: 30 }, contractFiles: [`test/${name}.check.sh`], protected: [], scope: [], deps: [], priority: 100,
})

/**
 * A planner whose calls numbered in `failing` end at once with no tool call; the others plan one task. `alike`: in the
 * same words each time (a provider refusing, FLOW.md F21.7); otherwise in other words each time (a broken planner).
 */
const flakyPlanner = (failing, { alike = false } = {}) => `
if (${js(failing)}.includes(CALL)) { process.stderr.write(${alike ? "'the service refused the request'" : "'crashed: ' + Math.random().toString(36).slice(2)"} + '\\n'); process.exit(1) }
write('test/v' + CALL + '.check.sh', 'test -f src/v' + CALL + '.txt\\n')
out('plan', { tasks: [${js(planned('v'))}].map((t) => ({ ...t, title: 'add v' + CALL, goal: 'src/v' + CALL + '.txt exists', acceptance: ['src/v' + CALL + '.txt exists'], check: { cmd: 'sh test/v' + CALL + '.check.sh', timeoutSec: 30 }, contractFiles: ['test/v' + CALL + '.check.sh'] })) })`

async function planning(body, config = {}) {
  const lab = agentLab()
  const project = await makeProject({
    config: {
      roles: { planner: 'p' },
      runners: { p: lab.define('p', body) },
      monitor: { pollSeconds: 0.05, killGraceSeconds: 1 },
      limits: { roleRetries: 2 },
      plan: { auto: true, autoWhenEmpty: true },
      ...config,
    },
  })
  return { project, ctx: project.ctx, lab }
}

const capQuestions = (ctx) => openEscalations(ctx, { kind: 'plan' }).filter((issue) => issue.context?.roleRetryCap === 'plan')

test('RR-9 C1: answering the planner\'s retry-cap question gives it one more try; a failure caps it and asks again; a plan that admits work clears the count', async () => {
  const { project, ctx } = await planning(flakyPlanner([1, 2, 3]))
  const state = loadState(ctx)
  for (let call = 1; call <= 2; call += 1) assert.equal((await runPlan(ctx, { state })).result, 'undetermined')
  const [first] = capQuestions(ctx)
  assert.ok(first, 'two failures in a row open the plan question')
  assert.equal(roleCapped(ctx, state, 'plan'), true)
  assert.equal(planDue(ctx, { state, tasks: [] }), false, 'automatic planning waits while the question is open')
  assert.match(first.recommendation, /Answering it gives the planner one more try/)

  // The 29-30 Nov answer: before RR-9 planning stayed off after it, with no question open.
  resolveEscalation(ctx, first.id, { answer: 'Transient planner failure; resume planning.', by: 'operator' })
  assert.equal(state.roleFailures.plan, 2, 'the count is kept: the answer is not a success')
  assert.equal(roleCapped(ctx, state, 'plan'), false)
  assert.equal(planDue(ctx, { state, tasks: [] }), true, 'the answered question lets the planner try once more')

  // That try fails too: capped again at once, with a new question.
  assert.equal((await runPlan(ctx, { state })).result, 'undetermined')
  const [second] = capQuestions(ctx)
  assert.ok(second && second.id !== first.id, 'a failure after the answer asks again')
  assert.equal(planDue(ctx, { state, tasks: [] }), false)

  resolveEscalation(ctx, second.id, { answer: 'The provider serves again.', by: 'operator' })
  const good = await runPlan(ctx, { state })
  assert.deepEqual([good.result, good.admitted], ['admitted', 1])
  assert.equal(project.state().roleFailures.plan, 0)
  assert.deepEqual(capQuestions(ctx), [])
})

test('RR-9 C2: a plan is a subject of F21.7 by its input: plans on different input failing alike are a refusal and wait uncounted; the same prompt failing alike is the planner\'s own', async () => {
  // The same input each time (nothing changed between the plans): one call failing alike, counted toward the cap.
  const same = await planning(flakyPlanner([1, 2, 3], { alike: true }), { limits: { roleRetries: 3 } })
  const sameState = loadState(same.ctx)
  for (let call = 1; call <= 3; call += 1) await runPlan(same.ctx, { state: sameState })
  assert.equal(same.project.state().refusals?.p?.subjects.length, 1, 'one subject: the same prompt')
  assert.equal(same.project.state().providers?.p, undefined, 'a prompt failing alike is not the provider\'s refusal (F21.7)')
  assert.equal(same.project.state().roleFailures.plan, 3)
  assert.equal(capQuestions(same.ctx).length, 1)

  // The input changes between the plans (here a task is added each time), as it does while a run goes on.
  const { project, ctx } = await planning(flakyPlanner([1, 2, 3], { alike: true }), { limits: { roleRetries: 5 } })
  const state = loadState(ctx)
  for (let call = 1; call <= 2; call += 1) {
    project.task({ id: `HUMAN${call}`, title: `a person's task ${call}` })
    await runPlan(ctx, { state })
  }
  const record = project.state().refusals?.p
  assert.deepEqual([record?.count, new Set(record?.subjects).size], [2, 2], 'two plans on different input are two calls')
  // Before RR-9 every plan was the subject "planner:plan:", so a planner refusing alone was never recognised.
  project.task({ id: 'HUMAN3', title: "a person's task 3" })
  const third = await runPlan(ctx, { state })
  assert.notEqual(third.result, 'undetermined', 'the third alike failure is a refusal, not a planner failure')
  assert.equal(project.state().providers?.p?.cause, 'refused')
  assert.equal(project.state().roleFailures.plan, 2, 'a refusal is not counted toward the retry cap')
  assert.deepEqual(capQuestions(ctx), [])
})

test('RR-9 C1: a retry-cap question is the manager\'s to answer under project authorization; an audit that reports findings stays the owner\'s', async () => {
  const project = await makeProject({ config: { authorization: { mode: 'project' }, limits: { roleRetries: 1 } } })
  const { ctx } = project
  const state = loadState(ctx)
  const cap = (await noteRoleResult(ctx, { role: 'plan', failed: true, detail: 'the planner ended abnormally (exit code 1)', n: 7, state })).escalation
  const findings = await openEscalation(ctx, { kind: 'audit', taskId: null, question: 'The levels are half the length the goal asks for. Continue?', recommendation: '', context: { critical: true, findings: [{ severity: 'critical', claim: 'short' }] }, notify: false })
  const auditCap = await openEscalation(ctx, { kind: 'audit', taskId: null, question: 'The audit failed 2 times in a row.', recommendation: '', context: { roleRetryCap: 'audit', failures: 2 }, notify: false })
  assert.deepEqual([cap, findings, auditCap].map((q) => isTechnicalQuestion(q, ctx.config)), [true, false, false], 'an audit cap of 2 failures with roleRetries 1 is past the first of its streak')
  assert.deepEqual(technicalQuestions(ctx).map((q) => q.id), [cap.id])

  const answer = (escalation) => applyManagerAction(ctx, { kind: 'answer', escalation, effect: 'none', ruling: 'The provider serves again; the planner tries once more.', observation: 'The last review ran normally.', reason: 'The failures were the provider\'s.' }, { state })
  const refused = await answer(findings.id)
  assert.equal(refused.applied, false)
  assert.match(refused.reason, /owner's/)
  assert.equal(roleCapped(ctx, state, 'plan'), true)
  const applied = await answer(cap.id)
  assert.equal(applied.applied, true, applied.reason)
  assert.equal(readEscalation(ctx, cap.id).resolvedBy, 'manager')
  assert.equal(roleCapped(ctx, state, 'plan'), false, 'the manager\'s answer gives the planner its one more try')

  // That try fails too: the question it asks is a person's. The manager answers only the first of a streak,
  // else a planner broken on its own would be retried, a review and a plan each time, without end.
  const again = (await noteRoleResult(ctx, { role: 'plan', failed: true, detail: 'plan.json does not parse', n: 8, state })).escalation
  assert.equal(again.context.failures, 2)
  assert.equal(isTechnicalQuestion(again, ctx.config), false)
  assert.equal(technicalQuestions(ctx).some((q) => q.id === again.id), false, 'not in the incident dossier')
  const second = await answer(again.id)
  assert.equal(second.applied, false)
  assert.equal(roleCapped(ctx, state, 'plan'), true)
})

test('RR-9 C3: the planner, auditor and frontier workers are judged by the limits they are charged by; the reserve stays for reviews', async () => {
  const project = await makeProject({ config: { roles: { planner: 'f', auditor: 'f' }, runners: { f: { preset: 'command', format: 'text', frontier: true, argv: ['true'] } }, budget: { frontier: { maxCallsPerDay: 10, reserveCalls: 3, maxUsdPerDay: 100, reserveUsd: 0, assumeUsdPerCall: 0.5 } } } })
  const { ctx } = project
  assert.equal(roleLimits(ctx.config.budget.frontier, 'planner').maxCallsPerDay, 7)
  assert.equal(roleLimits(ctx.config.budget.frontier, 'verifier').maxCallsPerDay, 10)
  const state = saveState(ctx, { ...loadState(ctx), budget: { day: today(), frontierCalls: 7, frontierUsd: 3.5 } })
  for (const role of ['planner', 'auditor', 'worker']) {
    const status = budgetStatus(ctx, { runner: 'f', role, state })
    assert.equal(status.available, false, role)
    assert.equal(chargeBudget(ctx, { role, runner: 'f', state }).ok, false, `${role}: the charge agrees`)
  }
  assert.equal(budgetStatus(ctx, { runner: 'f', role: 'verifier', state }).available, true)
  assert.equal(budgetStatus(ctx, { runner: 'f', state }).available, true, 'with no role: the configured limits, as before')

  // Before RR-9 the planner passed the full limits, made plans/<n> and a scratch checkout, and was refused.
  const plan = await runPlan(ctx, { state })
  assert.equal(plan.ran, false)
  assert.equal(existsSync(ctx.paths.planDir(1)), false, 'no plan record for a plan the budget refuses')
})

test('RR-9 C3: while the budget refuses them, plans, audits, splits and canaries are not due, and the notice frontier-budget says until when', async () => {
  const lab = agentLab()
  const project = await makeProject({
    config: {
      roles: { planner: 'f', auditor: 'f', verifier: 'f' },
      runners: { f: { ...lab.define('f', "out('plan', { tasks: [] })"), frontier: true } },
      plan: { auto: true, autoWhenEmpty: true },
      audit: { everyTicks: 1, everyAccepted: 0 },
      verification: { mode: 'required', canary: { required: true, maxAgeHours: 24 } },
      budget: { frontier: { maxCallsPerDay: 10, reserveCalls: 3, maxUsdPerDay: 100, reserveUsd: 0, assumeUsdPerCall: 0.5 } },
    },
  })
  const { ctx } = project
  const at = (calls) => saveState(ctx, { ...loadState(ctx), activeTicksSinceAudit: 5, budget: { day: today(), frontierCalls: calls, frontierUsd: calls / 2 } })
  const big = project.task({ id: 'BIG' }, { status: 'running' })
  transitionTask(ctx, big.id, 'blocked', { reason: 'needs-split' })

  let state = at(2)
  assert.deepEqual([planDue(ctx, { state, tasks: [] }), auditDue(ctx, { state }), splitsDue(ctx, [project.reload('BIG')], state).length, canaryDue(ctx, { state, dispatching: true })], [true, true, 1, true])
  assert.equal(budgetCondition(ctx, state), null)

  state = at(7) // down to the reserve
  assert.deepEqual([planDue(ctx, { state, tasks: [] }), auditDue(ctx, { state }), splitsDue(ctx, [project.reload('BIG')], state).length], [false, false, 0])
  assert.equal(canaryDue(ctx, { state, dispatching: true }), true, 'a canary is the verifier\'s and may use the reserve')
  assert.match(budgetCondition(ctx, state).reason, /down to its reserve .* plans, audits and frontier workers wait until \d{4}-\d\d-\d\d 00:00 UTC/)
  assert.equal(planningBlocker(ctx, { state, tasks: [] }).code, 'budget')

  const rolled = { ...state, budget: { day: '2000-01-01', frontierCalls: 10, frontierUsd: 5 } }
  assert.equal(auditDue(ctx, { state: rolled }), true, 'its interval kept: due again once the day rolls')

  state = at(9) // a canary's two calls no longer fit
  assert.equal(canaryDue(ctx, { state, dispatching: true }), false, 'before RR-9 it was due, and refused, on every tick')
  state = at(10)
  assert.match(budgetCondition(ctx, state).reason, /is spent .* reviews, coaching, the manager, plans and audits wait/)
  const { notices } = await evaluateConditions(ctx, { state })
  assert.deepEqual(notices.map((notice) => notice.kind).filter((kind) => ['planning', 'frontier-budget'].includes(kind)), ['planning', 'frontier-budget'])
})

test('RR-9 C4: planning that cannot add work is a notice and in the progress headline; a full queue is reported only while nothing can move', async () => {
  const { project, ctx } = await planning(flakyPlanner([1, 2]), { plan: { auto: true, autoWhenEmpty: true, maxPending: 1, readyTarget: 3 } })
  const state = loadState(ctx)
  assert.equal(planningBlocker(ctx, { state, tasks: [] }), null)

  await runPlan(ctx, { state })
  await runPlan(ctx, { state })
  const capped = planningBlocker(ctx, { state, tasks: [] })
  assert.equal(capped.code, 'capped')
  assert.match(capped.detail, /failed 2 times in a row and stopped; answering its plan question gives it one more try/)
  const { notices } = await evaluateConditions(ctx, { state })
  assert.deepEqual(notices.filter((notice) => notice.kind === 'planning').map((notice) => notice.reason), [capped.detail])
  const report = progressReport(ctx)
  assert.match(progressHeadline(report).join('\n'), /new work is not stopped\. No new tasks are being planned: the planner failed 2 times/, 'status and digest')
  assert.match(progressLines(report, { now: Date.now() }).join('\n'), /No new tasks are being planned: the planner failed 2 times/, 'ratchet progress')

  // A full pending queue that nothing moves in: the only pending task waits on one that is blocked.
  resolveEscalation(ctx, capQuestions(ctx)[0].id, { answer: 'looked', by: 'operator' })
  const stuck = project.task({ id: 'STUCK' }, { status: 'running' })
  transitionTask(ctx, stuck.id, 'blocked', { reason: 'test' })
  project.task({ id: 'WAITS', deps: ['STUCK'] })
  const full = planningBlocker(ctx, { state: loadState(ctx), tasks: [project.reload('STUCK'), project.reload('WAITS')] })
  assert.equal(full?.code, 'pending-full', 'nothing can run and the pending queue is full')
  const moving = [project.reload('STUCK'), { ...project.reload('WAITS'), status: 'running' }]
  assert.equal(planningBlocker(ctx, { state: loadState(ctx), tasks: moving }), null, 'while work moves, a full queue is normal')
})

test('RR-9 C4: an empty queue is a stall once nothing has moved for notify.stallMinutes, unless work is in flight or the goal is met', async () => {
  const lab = agentLab()
  const project = await makeProject({ config: { notify: { stallMinutes: 30 }, roles: { planner: 'p' }, runners: { p: lab.define('p', '') }, plan: { auto: true, autoWhenEmpty: true } } })
  let offset = 0
  const now = () => new Date(Date.now() + offset)
  const ctx = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config: project.ctx.config, env: cleanEnv(), clock: { now, iso: () => now().toISOString(), mono: monoNow }, log: () => {} })
  ctx.journal.append('attempt.end', { taskId: 'T0001', attempt: 1, outcome: 'accepted', ended: 'normal', claimedDone: true })
  assert.equal(stalledSince(ctx, []), null)
  offset = 31 * 60_000
  const stalled = stalledSince(ctx, [])
  assert.equal(stalled?.ready, 0, 'before RR-9 an empty queue was never stalled')
  assert.ok(stalled.minutes >= 30)
  assert.equal(stalledSince(ctx, [{ id: 'G', status: 'gated' }]), null, 'a task waiting for its review is in flight')
  assert.equal(stalledSince(ctx, [{ id: 'P', status: 'proposed' }]), null, 'a planned task waiting for a person\'s approval')
  const manual = createContext({ repo: project.repo, stateDir: project.ctx.stateDir, config: { ...project.ctx.config, plan: { ...project.ctx.config.plan, auto: false } }, env: cleanEnv(), clock: ctx.clock, log: () => {} })
  assert.equal(stalledSince(manual, []), null, 'without automatic planning nothing refills the queue by itself: a person adds work')
  saveState(ctx, { ...loadState(ctx), goalMet: { at: now().toISOString(), commit: project.head } })
  assert.equal(stalledSince(ctx, []), null, 'a met goal is not a stall')
})

test('RR-9 C4: on real cycles, a planner that stopped leaves the notice planning on the record while every cycle is idle; an answer lets the next cycle plan', async () => {
  const p = await startProject({
    agents: { p: `const CALL = bump()
if (CALL <= 2) { process.stderr.write('crashed: ' + Math.random().toString(36).slice(2) + '\\n'); process.exit(1) }
write('test/later.check.sh', 'test -f src/later.txt\\n')
out('plan', { tasks: [${js(planned('later'))}] })`,
      w: "write('src/later.txt', 'here\\n')" },
    config: { roles: { planner: 'p', worker: ['w'] }, limits: { roleRetries: 2 }, plan: { auto: true, autoWhenEmpty: true } },
  })
  for (let i = 0; i < 4 && p.openEscalations('plan').length === 0; i += 1) assert.equal(await p.tick(), 0)
  const [question] = p.openEscalations('plan')
  assert.equal(question?.context?.roleRetryCap, 'plan')
  assert.equal(await p.tick(), 0)
  assert.equal(p.events('tick.idle').length > 0, true, 'with the planner capped and nothing else due, the cycle is idle')
  const notice = (loadState(p.ctx).notices ?? []).find((entry) => entry.kind === 'planning')
  assert.match(notice?.reason ?? '', /the planner failed 2 times in a row and stopped/, 'an idle cycle sets the notice: it is why the cycle is idle')
  assert.equal(p.events('notice').filter((event) => event.kind === 'planning').length, 1, 'journaled once')

  resolveEscalation(p.ctx, question.id, { answer: 'The provider serves again.', by: 'operator' })
  assert.equal(await p.tick(), 0)
  assert.equal(p.counter('p'), 3, 'the answer gave the planner one more try, without "ratchet resume"')
  assert.ok(p.events('plan.result').some((event) => event.result === 'admitted'))
  assert.equal((loadState(p.ctx).notices ?? []).some((entry) => entry.kind === 'planning'), false, 'and the notice cleared')
})
