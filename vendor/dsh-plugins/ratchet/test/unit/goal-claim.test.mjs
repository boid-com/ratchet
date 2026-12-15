/**
 * FL-12, "the goal is met" said by an empty plan (FLOW.md F12): with `goalClaims.mode: "check"` a plan that
 * proposes no task while nothing can advance is a claim, checked against the requirement audit. Gaps go back
 * to the next plan by id, a bounded number of times; then, or when nothing is open, the owner is asked. A claim
 * is never counted as a planner failure, never accepts anything and never marks a requirement met. Off, an
 * empty plan is a failed plan, as before (the FL-10 stop: two of them and the planner is capped).
 */
import assert from 'node:assert/strict'
import { after, describe, test } from 'node:test'
import { plannerPrompt } from '../../src/brief.mjs'
import { CAPABILITIES } from '../../src/cli.mjs'
import { decide } from '../../src/escalations.mjs'
import { readRun } from '../../src/requirement-audit.mjs'
import { loadState } from '../../src/state.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const requirement = (acceptance) => ({ source: 'GOAL', disposition: 'required', acceptance, checks: [], terms: [] })
const MISSION = { RA: requirement(['RA one']), RB: requirement(['RB one']) }
const FILES = { 'src/a.txt': 'broken\n', 'src/b.txt': 'broken\n', 'test/keep.txt': 'kept\n' }
const checkOf = (file) => ({ cmd: `grep -qx fixed src/${file}.txt`, timeoutSec: 10 })
/** Task A fixes src/a.txt; any other task src/b.txt. */
const WORKER = "write(TASK_ID === 'A' ? 'src/a.txt' : 'src/b.txt', 'fixed\\n')"
/** A planner that always says the goal is met. */
const EMPTY = "bump(); out('plan', { tasks: [] })"
/** A planner whose second plan does what the hand-back asked: a task for RB. */
const LISTENS = `
const n = bump()
if (n === 2 && prompt.includes('- RB (noTask)')) {
  write('test/rb.check.sh', 'grep -qx fixed src/b.txt\\n')
  out('plan', { tasks: [{ title: 'fix b', goal: 'src/b.txt says fixed', requirements: ['RB'], acceptance: ['RB one'],
    check: { cmd: 'sh test/rb.check.sh', timeoutSec: 30 }, contractFiles: ['test/rb.check.sh'], protected: [], scope: [], deps: [], priority: 100 }] })
} else out('plan', { tasks: [] })`

const SECTION = '## The goal is not met yet'

/** RA proven by an accepted task A; RB with no task; a planner that is due whenever nothing is queued. */
async function claimProject({ planner = EMPTY, goalClaims = { mode: 'check' }, mission = MISSION, config = {} } = {}) {
  const p = await startProject({
    files: FILES,
    agents: { w: WORKER, p: planner },
    config: {
      roles: { planner: 'p' },
      plan: { auto: true, approval: 'contract-gate' },
      mission: { enforce: false, requirements: mission, minimumHours: 0 },
      goalClaims,
      ...config,
    },
  })
  await p.addTask({ id: 'A', requirements: ['RA'], acceptance: ['RA one'], check: checkOf('a') })
  return p
}

const results = (p) => p.events('plan.result').map((event) => event.result)
const kinds = (p) => p.events('escalation.open').map((event) => event.kind)
const plannerPrompts = (p) => p.prompts('p').map((entry) => entry.prompt)

describe('a plan that says the goal is met (FL-12)', () => {
  test('off: two empty plans with a requirement open cap the planner as broken, as in FL-10', async () => {
    const p = await claimProject({ goalClaims: { mode: 'off' } })
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    assert.equal(p.task('A').status, 'accepted', p.logs.join('\n'))
    await p.tick()
    assert.deepEqual(results(p), ['none-admitted', 'none-admitted'])
    assert.deepEqual(kinds(p), ['plan'])
    assert.equal(loadState(p.ctx).roleFailures.plan, 2)
    assert.equal(p.events('plan.claim').length, 0)
    assert.ok(plannerPrompts(p).every((prompt) => !prompt.includes(SECTION)))
    assert.equal(loadState(p.ctx).goalClaim, undefined)
  })

  test('check: two empty plans with a requirement open are claims; the gap goes back by id; at the limit the owner is asked, plainly', async () => {
    const p = await claimProject()
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    assert.equal(p.task('A').status, 'accepted', p.logs.join('\n'))
    await p.tick()
    await p.tick()
    await p.tick()

    // Three plans ran (the fourth cycle waits for the owner); none counted as a failure.
    assert.equal(p.counter('p'), 3)
    assert.deepEqual(results(p), ['goal-claimed', 'goal-claimed', 'goal-claimed'])
    assert.equal(loadState(p.ctx).roleFailures.plan, 0)
    assert.deepEqual(kinds(p), ['goal-claim'])
    assert.deepEqual(p.events('plan.claim').map((event) => [event.decision, event.gaps, event.handback]), [
      ['handed-back', ['RB'], 1], ['handed-back', ['RB'], 2], ['asked', ['RB'], 2],
    ])
    assert.ok(p.events('plan.claim').every((event) => Number.isInteger(event.audit)))

    // The hand-back names the gap and how to answer it; the first plan saw no such section.
    const [first, second, third] = plannerPrompts(p)
    assert.ok(!first.includes(SECTION))
    for (const [prompt, n] of [[second, 1], [third, 2]]) {
      assert.ok(prompt.includes(SECTION), prompt)
      assert.ok(prompt.includes(`hand-back ${n} of 2`), prompt)
      assert.ok(prompt.includes('- RB (noTask):\n  - RB one (unclaimed)'), prompt)
      assert.ok(prompt.includes('naming in `requirements` the ids it serves'), prompt)
      assert.ok(!prompt.includes('- RA ('), 'a requirement that works is not handed back')
    }

    // The owner's question says what the planner said and what the audit says, and is not about a broken runner.
    const [question] = p.escalations().filter((escalation) => escalation.kind === 'goal-claim')
    assert.match(question.question, /^The planner says the goal is met \(plan 3\): it proposed no task, and no task is left to run\. The requirement audit of 2 requirements says: 1 works, 1 noTask; not working yet: RB, shown to the planner 2 times\. Is the goal met, or what is missing\?$/)
    assert.doesNotMatch(`${question.question} ${question.recommendation}`, /failed|wrong with the planner/)

    // A claim accepts nothing and marks nothing met: RB is still without a task, nothing new was made.
    const run = readRun(p.ctx, 'last')
    assert.equal(run.trigger, 'goal-claim')
    assert.deepEqual(Object.fromEntries(run.requirements.map((row) => [row.id, row.status])), { RA: 'works', RB: 'noTask' })
    assert.deepEqual(p.tasks().map((task) => [task.id, task.status]), [['A', 'accepted']])
  })

  test("check: the owner's answer starts the count again; the next streak ends in a new question", async () => {
    const p = await claimProject({ goalClaims: { mode: 'check', handbacks: 1 } })
    await p.tick()
    await p.tick()
    const [first] = p.escalations().filter((escalation) => escalation.kind === 'goal-claim')
    assert.equal(first.status, 'open')
    await p.tick()
    assert.equal(p.counter('p'), 2, 'no plan while the question is open')

    decide(p.ctx, first.id, 'RB is still wanted: src/b.txt must say fixed')
    await p.tick()
    await p.tick()
    assert.equal(p.counter('p'), 4)
    assert.deepEqual(p.events('plan.claim').map((event) => [event.decision, event.handback]), [
      ['handed-back', 1], ['asked', 1], ['handed-back', 1], ['asked', 1],
    ])
    const questions = p.escalations().filter((escalation) => escalation.kind === 'goal-claim')
    assert.deepEqual(questions.map((escalation) => escalation.status), ['resolved', 'open'])
    assert.notEqual(questions[1].id, first.id)
    assert.ok(questions[1].question.includes('(plan 4)'))
  })

  test('check: a plan run while the owner is asked restates that question, never a second one; work admitted later answers it', async () => {
    const planner = `const n = bump()
if (n === 3) {
  write('test/rb.check.sh', 'grep -qx fixed src/b.txt\\n')
  out('plan', { tasks: [{ title: 'fix b', goal: 'src/b.txt says fixed', requirements: ['RB'], acceptance: ['RB one'],
    check: { cmd: 'sh test/rb.check.sh', timeoutSec: 30 }, contractFiles: ['test/rb.check.sh'], protected: [], scope: [], deps: [], priority: 100 }] })
} else out('plan', { tasks: [] })`
    const p = await claimProject({ planner, goalClaims: { mode: 'check', handbacks: 0 } })
    await p.tick()
    const [asked] = p.escalations()
    assert.equal(asked.kind, 'goal-claim')
    assert.deepEqual(asked.context.gaps, ['RB'])

    // A task for RB now exists and is held: nothing can advance, and RB is no longer without a task.
    await p.addTask({ id: 'B', requirements: ['RB'], acceptance: ['RB one'], check: checkOf('b') })
    assert.equal(p.run(['task', 'hold', 'B', 'not now']).code, 0)
    p.run(['plan'])
    const [restated, ...others] = p.escalations()
    assert.equal(others.length, 0, 'no second question')
    assert.equal(restated.id, asked.id)
    assert.deepEqual(restated.context, { goalClaim: true, plan: 2, audit: p.events('plan.claim').at(-1).audit, gaps: [], handbacks: 0 })
    assert.match(restated.question, /\(plan 2\).* The requirement audit of 2 requirements says: 1 works, 1 open\. Is the goal met\?$/)
    assert.equal(typeof restated.amendedAt, 'string')
    assert.deepEqual(p.events('escalation.amended').map((event) => [event.id, event.kind]), [[asked.id, 'goal-claim']])
    assert.deepEqual(p.events('plan.claim').map((event) => [event.decision, event.escalation]), [['asked', asked.id], ['asked', asked.id]])

    // A plan that admits work answers the question, as Ratchet, and forgets the claim.
    p.run(['plan'])
    const [answered] = p.escalations()
    assert.deepEqual([answered.status, answered.answer, answered.resolvedBy], ['resolved', 'Plan 3 admitted new work.', 'ratchet'])
    assert.equal(loadState(p.ctx).goalClaim, undefined)
  })

  test('check: `ratchet plan` while work can still advance is no claim (and, as before, a plan that admitted nothing)', async () => {
    const p = await claimProject()
    p.run(['plan'])
    assert.deepEqual(results(p), ['none-admitted'])
    assert.equal(p.events('plan.claim').length, 0)
    assert.equal(loadState(p.ctx).roleFailures.plan, 1)
  })

  test('check: the plan after a hand-back plans the gap; its work clears the claim; once all works the owner is asked whether the goal is met', async () => {
    const p = await claimProject({ planner: LISTENS })
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    await p.tick()
    const fixB = p.tasks().find((task) => task.title === 'fix b')
    assert.ok(fixB, p.logs.join('\n'))
    assert.deepEqual(fixB.requirements, ['RB'])
    assert.equal(loadState(p.ctx).goalClaim, undefined)
    await p.tick()
    assert.equal(p.task(fixB.id).status, 'accepted', p.logs.join('\n'))
    assert.deepEqual(results(p), ['goal-claimed', 'admitted', 'goal-claimed'])
    assert.deepEqual(p.events('plan.claim').map((event) => [event.decision, event.gaps]), [['handed-back', ['RB']], ['asked', []]])
    const [question] = p.escalations().filter((escalation) => escalation.kind === 'goal-claim')
    assert.match(question.question, /The requirement audit of 2 requirements says: 2 works\. Is the goal met\?$/)
    await p.tick()
    assert.equal(p.counter('p'), 3, 'automatic planning waits for the answer')
  })

  test('check: with no requirements, or no hand-backs allowed, the owner is asked at once', async () => {
    const none = await claimProject({ mission: {} })
    await none.tick()
    assert.deepEqual(none.events('plan.claim').map((event) => event.decision), ['asked'])
    assert.match(none.escalations()[0].question, /The project states no requirements to check that against\. Is the goal met\?$/)

    const direct = await claimProject({ goalClaims: { mode: 'check', handbacks: 0 } })
    await direct.tick()
    assert.deepEqual(direct.events('plan.claim').map((event) => [event.decision, event.gaps, event.handback]), [['asked', ['RB'], 0]])
  })

  test('check: the question says what the goal check says about the tip', async () => {
    const goal = { doneCmd: 'grep -qx fixed src/b.txt' }
    const fresh = await claimProject({ mission: {}, config: { goal } })
    await fresh.tick()
    assert.match(fresh.escalations()[0].question, /no task is left to run\. The goal check \(goal\.doneCmd\) has not run on this tip yet; the next cycle runs it\. The project states no requirements/)

    const checked = await claimProject({ goalClaims: { mode: 'check', handbacks: 1 }, config: { goal } })
    await checked.tick()
    await checked.tick()
    assert.deepEqual(checked.events('goal.check').map((event) => event.state).at(-1), 'fail')
    assert.equal(loadState(checked.ctx).goalMet, null)
    assert.match(checked.escalations()[0].question, /no task is left to run\. The goal check \(goal\.doneCmd\) does not pass on the tip\. The requirement audit/)
  })

  test('the planner prompt without a claim is the prompt as before', () => {
    const base = { goal: 'g', decisions: '', taskTable: '(none)', maxTasks: 4 }
    assert.equal(plannerPrompt({ ...base, claim: null }), plannerPrompt(base))
    assert.ok(plannerPrompt({ ...base, claim: 'RB' }).includes(`${SECTION}\n\nRB`))
    assert.ok(CAPABILITIES.includes('plan.claims'))
  })
})
