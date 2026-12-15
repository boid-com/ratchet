// RR-7: the manager answers the run's technical questions. From a previous run (28-29 Nov): every question
// that stopped work there was about the run, not the product (a reviewer whose login had expired, a flaky test blamed
// on a documentation task, a suite red from a known cause), and each was answered by an operator outside Ratchet with
// the sealed commands. Under project authorization an incident review does that now: it is due once a technical
// question has waited manager.incidentMinutes, it sees the question with the suite's and providers' evidence, and it
// may answer with a closed action that Ratchet validates. The owner's questions stay the owner's.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { monoNow } from '../../src/clock.mjs'
import { createContext } from '../../src/context.mjs'
import { openEscalation, readEscalation } from '../../src/escalations.mjs'
import { applyManagerAction, incidentDue, managerPrompt } from '../../src/manager.mjs'
import { loadState } from '../../src/state.mjs'
import { runTick } from '../../src/tick.mjs'
import { agent, tmp } from '../helpers/kit.mjs'
import { cleanEnv, cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const MINUTE = 60_000
const WORKER = "write('src/' + TASK_ID + '.txt', 'fixed\\n')"
const own = (id) => ({ id, check: { cmd: `grep -qx fixed src/${id}.txt`, timeoutSec: 30 } })
const PASS = "out('verdict', { verdict: 'pass', counterexamples: [], ambiguities: [] })"

/** A manager that answers the first question its snapshot lists, with a retry; otherwise it does nothing. */
const ANSWERING = `bump()
const at = prompt.indexOf('Supervisor snapshot:\\n')
const snapshot = JSON.parse(prompt.slice(at + 'Supervisor snapshot:\\n'.length, prompt.indexOf('\\n\\nCopied evidence')))
note('snapshots', JSON.stringify(snapshot))
const question = (snapshot.questions ?? [])[0]
out('manager', question === undefined ? { summary: 'Nothing to change.', actions: [] } : { summary: 'A question about the run.', actions: [{
  kind: 'answer', escalation: question.id, effect: 'retry', taskId: question.taskId,
  ruling: 'The reviewer could not run; the work was never judged. It is redone.',
  approach: 'Redo the same change; the review will run normally.',
  observation: 'Each review ended abnormally within a second, before reading the change.',
  reason: 'Nothing about the work was found wrong.' }] })`

function movableClock() {
  let offset = 0
  const now = () => new Date(Date.now() + offset)
  return { now, iso: () => now().toISOString(), mono: monoNow, advance: (ms) => { offset += ms } }
}

async function project({ marker, authorization = 'project', incidentMinutes = 10, manager = ANSWERING }) {
  // A reviewer that crashes while `marker` exists, each time in other words, so it reads as a broken run, not a
  // provider out (FLOW.md F21.7 needs alike words).
  const REVIEWER = `if (fs.existsSync(${JSON.stringify(marker)})) { process.stderr.write('crashed: ' + Math.random().toString(36).slice(2) + '\\n'); process.exit(1) }\n${PASS}`
  const p = await startProject({
    files: { 'src/a.txt': 'broken\n', 'test/keep.txt': 'kept\n' },
    agents: { w: WORKER, v: (repo) => agent(repo, 'v', REVIEWER, { frontier: true }), m: (repo) => agent(repo, 'm', manager, { frontier: true }) },
    config: {
      authorization: { mode: authorization },
      roles: { worker: ['w'], verifier: 'v', manager: 'm' },
      verification: { mode: 'required', canary: { required: false, maxAgeHours: 24 } },
      manager: { intervalMinutes: 60, incidentMinutes },
      tick: { maxAttempts: 4 },
    },
  })
  const clock = movableClock()
  const ctx = createContext({ repo: p.dir, stateDir: join(p.dir, '.ratchet'), config: p.ctx.config, env: cleanEnv(), clock,
    log: (level, message) => p.logs.push(`${level}: ${message}`) })
  return { p, ctx, clock, tick: async () => assert.equal(await runTick(ctx, { handleSignals: false }), 0, p.logs.join('\n')) }
}

test('RR-7: a question about the run is answered by an incident review: the blocked task is retried and accepted, nobody is asked', async () => {
  const dir = tmp('ratchet-answer-')
  const marker = join(dir, 'reviewer-broken')
  writeFileSync(marker, '')
  const { p, ctx, clock, tick } = await project({ marker })
  await p.addTask(own('a'))
  for (let i = 0; i < 4 && p.escalations().length === 0; i += 1) await tick()
  const [question] = p.escalations()
  assert.equal(question?.kind, 'verify-disputed', p.logs.join('\n'))
  assert.equal(p.task('a').status, 'blocked')
  const reviews = p.counter('m')
  const decisionsNow = () => (existsSync(ctx.paths.decisions()) ? readFileSync(ctx.paths.decisions(), 'utf8') : null)
  const decisions = decisionsNow()

  // Not yet: the question has not waited incidentMinutes.
  await tick()
  assert.equal(p.counter('m'), reviews, 'no review before the question has waited')

  rmSync(marker) // the reviewer serves again
  clock.advance(11 * MINUTE)
  await tick()
  assert.equal(p.counter('m'), reviews + 1, 'the incident review ran before the hour was up')
  const result = loadState(p.ctx).manager.result
  assert.equal(result.incident, question.id)
  assert.deepEqual(result.actions.map(({ action, applied }) => [action.kind, applied]), [['answer', true]], JSON.stringify(result))
  const answered = readEscalation(p.ctx, question.id)
  assert.equal(answered.status, 'resolved')
  assert.equal(answered.resolvedBy, 'manager')
  assert.match(answered.answer, /The reviewer could not run/)
  assert.equal(decisionsNow(), decisions, 'an answer about the run is no standing decision')
  assert.equal(loadState(p.ctx).manager.recoveries.a, 1, 'one of the task\'s recoveries')

  // The snapshot carried the question with its context.
  const seen = JSON.parse(p.notes('m', 'snapshots').at(-1))
  assert.equal(seen.questions[0].id, question.id)
  assert.ok('suite' in seen && 'providers' in seen)

  for (let i = 0; i < 3 && p.task('a').status !== 'accepted'; i += 1) await tick()
  assert.equal(p.task('a').status, 'accepted', p.logs.join('\n'))
  assert.deepEqual(p.openEscalations(), [])

  // One review per question: no further incident review for it.
  clock.advance(11 * MINUTE)
  await tick()
  assert.equal(p.counter('m'), reviews + 1)
})

test('RR-7: the owner\'s questions are never the manager\'s, nor any question without project authorization; one without a task closes with a ruling, not a retry', async () => {
  const dir = tmp('ratchet-answer-')
  const { p } = await project({ marker: join(dir, 'never') })
  await p.addTask(own('a'))
  const state = loadState(p.ctx)
  const answer = (escalation, effect = 'none') => applyManagerAction(p.ctx, { kind: 'answer', escalation, effect, ruling: 'It is fine.', observation: 'Looked.', reason: 'Because.' }, { state })
  const owner = await openEscalation(p.ctx, { kind: 'goal-claim', taskId: null, question: 'Is the goal met?', recommendation: '', context: {}, notify: false })
  assert.match((await answer(owner.id)).reason, /goal-claim question is the owner's/)
  const fix = await openEscalation(p.ctx, { kind: 'test-fix', taskId: 'a', question: 'Apply this test fix?', recommendation: '', context: {}, notify: false })
  assert.equal((await answer(fix.id)).applied, false)
  assert.equal(readEscalation(p.ctx, owner.id).status, 'open')

  const infra = await openEscalation(p.ctx, { kind: 'infra', taskId: null, question: 'The suite fails.', recommendation: '', context: {}, notify: false })
  assert.match((await answer(infra.id, 'retry')).reason, /not about a task/)
  assert.equal((await answer(infra.id)).applied, true, 'a technical question closes with a ruling')
  assert.equal(readEscalation(p.ctx, infra.id).resolvedBy, 'manager')
  assert.match((await answer(infra.id)).reason, /no open question/)

  const human = await project({ marker: join(dir, 'never'), authorization: 'human' })
  const asked = await openEscalation(human.p.ctx, { kind: 'infra', taskId: null, question: 'The suite fails.', recommendation: '', context: {}, notify: false })
  const refused = await applyManagerAction(human.p.ctx, { kind: 'answer', escalation: asked.id, effect: 'none', ruling: 'Fine.', observation: 'Looked.', reason: 'Because.' }, { state: loadState(human.p.ctx) })
  assert.match(refused.reason, /not under project authorization/)
  assert.equal(managerPrompt(human.p.ctx, loadState(human.p.ctx)).includes('Technical questions are open'), false, 'nor is it told about them')
})

test('RR-7: incidentDue is off at 0, waits incidentMinutes, and wants one review per question', async () => {
  const dir = tmp('ratchet-answer-')
  const { p, ctx, clock } = await project({ marker: join(dir, 'never') })
  const question = await openEscalation(ctx, { kind: 'task-failed', taskId: null, question: 'It failed.', recommendation: '', context: {}, notify: false })
  assert.equal(incidentDue(ctx, loadState(ctx)), null, 'not at once')
  clock.advance(10 * MINUTE)
  assert.equal(incidentDue(ctx, loadState(ctx))?.id, question.id)
  assert.equal(incidentDue(ctx, { manager: { lastAt: clock.iso() } }), null, 'not after a review since it was raised')
  assert.equal(incidentDue({ ...ctx, config: { ...ctx.config, manager: { ...ctx.config.manager, incidentMinutes: 0 } } }, loadState(ctx)), null, 'off at 0')
  assert.ok(existsSync(p.dir))
})

test('RR-7 (review): an answer retries only what the manager\'s own retry may, and does not close what something still waits on', async () => {
  const { updateTask } = await import('../../src/ledger.mjs')
  const { changeState } = await import('../../src/regression.mjs')
  const dir = tmp('ratchet-answer-')
  const marker = join(dir, 'reviewer-broken')
  writeFileSync(marker, '')
  const { p, tick } = await project({ marker, incidentMinutes: 0 })
  await p.addTask(own('a'))
  for (let i = 0; i < 4 && p.escalations().length === 0; i += 1) await tick()
  const [question] = p.escalations()
  assert.equal(p.task('a').status, 'blocked', p.logs.join('\n'))
  // As if its last attempt had been one whose worker tampered with the tests.
  updateTask(p.ctx, 'a', (task) => { task.attempts.at(-1).outcome = 'tamper-reject' })
  const act = (fields) => applyManagerAction(p.ctx, { kind: 'answer', escalation: question.id, ruling: 'Redo it.', observation: 'Looked.', reason: 'Because.', approach: 'Again.', ...fields }, { state: loadState(p.ctx) })
  assert.match((await act({ effect: 'retry' })).reason, /ended tamper-reject/, 'no retry past an attempt that tampered')
  assert.match((await act({ effect: 'none' })).reason, /answer with a retry, or leave the question open/, 'nor a close that leaves the task stuck')
  assert.equal(readEscalation(p.ctx, question.id).status, 'open')
  updateTask(p.ctx, 'a', (task) => { task.attempts.at(-1).outcome = 'verify-held' })
  assert.match((await act({ effect: 'retry', approach: '' })).reason, /needs the approach/)
  changeState(p.ctx, null, (state) => { state.holds = [...state.holds, { kind: 'baseline', reason: 'red', since: new Date().toISOString() }] })
  const held = await openEscalation(p.ctx, { kind: 'infra', taskId: null, question: 'The suite fails.', recommendation: '', context: { hold: 'baseline' }, notify: false })
  const closing = await applyManagerAction(p.ctx, { kind: 'answer', escalation: held.id, effect: 'none', ruling: 'Fine.', observation: 'Looked.', reason: 'Because.' }, { state: loadState(p.ctx) })
  assert.match(closing.reason, /baseline hold it asks about still stands/)
})
