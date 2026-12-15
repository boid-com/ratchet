// FLOW.md F4.5 with section 7.7: a task the requirement auditor proposes waits as `proposed` for a person, under
// any `plan.approval`. Under `contract-gate` it is not an admission an interruption cut short: planning goes on
// beside it (ticks, `ratchet plan`, the manager's replan), and the digest and CHECKPOINT list it as waiting.
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { renderCheckpoint, renderDigest } from '../../src/checkpoint.mjs'
import { loadTasks } from '../../src/ledger.mjs'
import { openEscalations } from '../../src/escalations.mjs'
import { planDue, runPlan, ungatedProposals } from '../../src/planner.mjs'
import { completeTable } from '../../src/requirement-auditor.mjs'
import { runRequirementAudit } from '../../src/requirement-audit.mjs'
import { loadState } from '../../src/state.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const js = JSON.stringify
const requirement = (acceptance) => ({ source: 'GOAL', disposition: 'required', acceptance, checks: [], terms: [] })
const MISSION = { RA: requirement(['RA one']), RB: requirement(['RB one', 'RB two']) }
const FILES = { 'src/a.txt': 'broken\n', 'src/b.txt': 'broken\n', 'test/keep.txt': 'kept\n' }
const checkOf = (file) => ({ cmd: `grep -qx fixed src/${file}.txt`, timeoutSec: 10 })
const WORKER = "write('src/' + TASK_ID.toLowerCase() + '.txt', 'fixed\\n')"
const AUDITOR_TASK = { title: 'Prove RB two', goal: 'Make the second statement of RB hold and prove it', acceptance: ['RB two'], check: { cmd: 'sh test/rb2-check.sh', timeoutSec: 10 }, contractFiles: ['test/rb2-check.sh'], requirements: ['RB'] }
const AUDITOR = `write('test/rb2-check.sh', 'grep -qx fixed src/rb2.txt\\n'); out('requirements', ${js({ lines: [{ requirement: 'RB', statements: [1], missing: 'RB two is claimed by no accepted task.', task: AUDITOR_TASK }] })})`
/** A planner that proposes one task, E, with a contract file. */
const PLANNED = { title: 'add E', goal: 'src/e.txt says fixed', acceptance: ['src/e.txt says fixed'], check: { cmd: 'sh test/e.check.sh', timeoutSec: 30 }, contractFiles: ['test/e.check.sh'], protected: [], scope: [], deps: [], priority: 100 }
const PLANNER = `bump(); write('test/e.check.sh', 'grep -qx fixed src/e.txt\\n'); out('plan', ${js({ tasks: [PLANNED] })})`

/** RA and RB one are done (no automatic planning meanwhile); the audit proposes a task for RB two, which waits for a person. */
async function project() {
  const p = await startProject({
    files: FILES,
    agents: { w: WORKER, a: AUDITOR, p: PLANNER },
    config: {
      mission: { enforce: false, requirements: MISSION, minimumHours: 0 },
      roles: { auditor: 'a', planner: 'p' },
      requirementAudit: { rerun: 0, auditor: true, maxProposals: 2 },
      plan: { approval: 'contract-gate', auto: false },
    },
  })
  for (const [id, requirements, acceptance] of [['A', ['RA'], ['RA one']], ['B', ['RB'], ['RB one']]]) {
    await p.addTask({ id, requirements, acceptance, check: checkOf(id.toLowerCase()) })
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    assert.equal(p.task(id).status, 'accepted', p.logs.join('\n'))
  }
  const audited = (await runRequirementAudit(p.ctx, { auditor: (input) => completeTable(p.ctx, input) })).run
  const [proposed] = audited.auditor.proposed
  assert.ok(proposed, 'the auditor proposed a task')
  assert.deepEqual([p.task(proposed).origin, p.task(proposed).status], ['auditor', 'proposed'])
  return { p, proposed }
}

test('under contract-gate an auditor\'s proposal is no interrupted admission, and automatic planning goes on beside it', async () => {
  const { p, proposed } = await project()
  // Automatic planning switched on now, as `ratchet config set plan.auto true` would: nothing else is planned.
  p.ctx.config = { ...p.ctx.config, plan: { ...p.ctx.config.plan, auto: true } }
  const gated = p.events('task.contract', proposed).length
  assert.deepEqual(ungatedProposals(p.ctx, loadTasks(p.ctx)), [], 'the proposal waits for a person by design')
  assert.equal(planDue(p.ctx, { state: loadState(p.ctx), tasks: loadTasks(p.ctx) }), true, 'a waiting proposal does not stand in for planned work')
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.equal(p.counter('p'), 1, 'the planner ran')
  assert.equal(p.events('plan.result').filter((event) => event.resumed === true).length, 0, 'no admission was "finished" again')
  assert.equal(p.events('task.contract', proposed).length, gated, 'the proposal\'s contract gate did not run again')
  assert.equal(p.task(proposed).status, 'proposed', 'it still waits for "ratchet task approve"')
})

test('"ratchet plan" and the manager\'s replan run the planner while an auditor\'s proposal waits', async () => {
  const { p, proposed } = await project()
  const asked = await runPlan(p.ctx, { operator: 'Plan the next tasks, please.' })
  assert.equal(asked.ran, true, asked.detail)
  assert.equal(p.counter('p'), 1)
  const guided = await runPlan(p.ctx, { state: loadState(p.ctx), refill: true, guidance: { hypothesis: 'E is next' } })
  assert.notEqual(guided.detail, `no planner ran: the admission of ${proposed}, which an interruption had left proposed, was finished first`)
  assert.equal(p.task(proposed).status, 'proposed')
})

test('the digest and CHECKPOINT list an auditor\'s proposal as waiting for approval under contract-gate', async () => {
  const { p, proposed } = await project()
  const digest = await renderDigest(p.ctx)
  assert.match(digest, new RegExp(`Awaiting approval \\(1, "ratchet task approve"\\)[^\\n]*${proposed}`))
  const checkpoint = await renderCheckpoint(p.ctx, { tick: 3, at: p.ctx.clock.iso(), idle: true, paused: false, state: loadState(p.ctx), tasks: loadTasks(p.ctx), escalations: openEscalations(p.ctx), events: [] })
  assert.match(checkpoint, new RegExp(`1 proposed task\\(s\\) await approval[^\\n]*${proposed}`))
})
