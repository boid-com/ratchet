import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { createContext } from '../../src/context.mjs'
import { approveTask } from '../../src/contract.mjs'
import { integrationRef } from '../../src/ledger.mjs'
import { completeTable } from '../../src/requirement-auditor.mjs'
import { KEEP_RUNS, countActiveTick, digestLine, readRun, requirementAuditDue, runLines, runNumbers, runRequirementAudit, runsDir } from '../../src/requirement-audit.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import { cleanEnv, cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

/**
 * FL-4 (FLOW.md F4) end to end: tasks accepted by real supervisor cycles with scripted workers, the table
 * built from the ledger, proofs re-run on the tip, sealed runs, the journal, the schedule, and the
 * auditor's part with a scripted auditor.
 */
const requirement = (acceptance) => ({ source: 'GOAL', disposition: 'required', acceptance, checks: [], terms: [] })
const MISSION = {
  RA: requirement(['RA one', 'RA two']),
  RB: requirement(['RB one', 'RB two']),
  RC: requirement(['RC one']),
  RD: requirement(['RD one']),
  RE: requirement(['RE one']),
}
const FILES = { 'src/a.txt': 'broken\n', 'src/b.txt': 'broken\n', 'src/c.txt': 'broken\n', 'src/d.txt': 'broken\n', 'test/keep.txt': 'kept\n' }
const checkOf = (file) => ({ cmd: `grep -qx fixed src/${file}.txt`, timeoutSec: 10 })
/** A worker that fixes the file named after its task (A → src/a.txt); any other task fixes src/rb2.txt. */
const WORKER = "if (['A', 'B', 'C', 'D'].includes(TASK_ID)) write('src/' + TASK_ID.toLowerCase() + '.txt', 'fixed\\n'); else write('src/rb2.txt', 'fixed\\n')"

/**
 * The project of criterion 1: RA fully proven by A; RB's second statement claimed by nothing; RC proven by C
 * at acceptance, whose check fails on the tip once a later commit breaks it; RD with only an open task;
 * RE with none.
 */
async function plantedProject({ agents = {}, config = {} } = {}) {
  const p = await startProject({
    files: FILES,
    agents: { w: WORKER, ...agents },
    config: { mission: { enforce: false, requirements: MISSION, minimumHours: 0 }, requirementAudit: { rerun: 10 }, ...config },
  })
  for (const [id, requirements, acceptance] of [['A', ['RA'], ['RA one', 'RA two']], ['B', ['RB'], ['RB one']], ['C', ['RC'], ['RC one']]]) {
    await p.addTask({ id, requirements, acceptance, check: checkOf(id.toLowerCase()) })
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    assert.equal(p.task(id).status, 'accepted', p.logs.join('\n'))
  }
  await p.addTask({ id: 'D', requirements: ['RD'], acceptance: ['RD one'], check: checkOf('d') })
  return p
}

/** Move integration to a new commit that changes `files`, as a later accepted change would. */
async function moveTip(p, files) {
  const state = loadState(p.ctx)
  const { commit } = await p.ctx.git.buildCommit({ base: state.integration, parents: [state.integration], files, message: 'a later change' })
  await p.ctx.git.updateRef(integrationRef(p.ctx.config), commit, state.integration)
  saveState(p.ctx, { ...state, integration: commit })
  return commit
}

/** The project's context with `requirementAudit` changed (the configuration of a context is frozen). */
function withConfig(p, { requirementAudit }) {
  const config = { ...p.ctx.config, requirementAudit: { ...p.ctx.config.requirementAudit, ...requirementAudit } }
  return createContext({ repo: p.dir, stateDir: join(p.dir, '.ratchet'), config, env: cleanEnv(), log: () => {} })
}

const statuses = (run) => Object.fromEntries(run.requirements.map((row) => [row.id, row.status]))
const row = (run, id) => run.requirements.find((entry) => entry.id === id)

describe('the requirement audit (FL-4)', () => {
  test('criterion 1 end to end: five planted states, a proof failing on the tip found by a re-run, the run sealed and journaled', async () => {
    const p = await plantedProject()
    const tip = await moveTip(p, { 'src/c.txt': 'broken again\n' })
    const result = await runRequirementAudit(p.ctx, { trigger: 'command' })
    assert.equal(result.ran, true)
    const run = result.run
    assert.deepEqual(statuses(run), { RA: 'works', RB: 'partly', RC: 'wrong', RD: 'open', RE: 'noTask' })
    assert.deepEqual(run.counts, { works: 1, partly: 1, open: 1, wrong: 1, noTask: 1 })
    assert.equal(run.tip, tip)
    // The proofs: A's and B's checks were re-run on the tip and pass; C's fails there, having passed at acceptance.
    const proof = (id, at = 0) => row(run, id).statements[at].proofs[0]
    assert.deepEqual([proof('RA').test, proof('RA').onTip.state, proof('RA').atAcceptance.state], ['check:A:main', 'pass', 'pass'])
    assert.deepEqual([proof('RC').atAcceptance.state, proof('RC').onTip.state, proof('RC').onTip.commit], ['pass', 'fail', tip])
    assert.deepEqual(row(run, 'RB').statements.map((s) => s.status), ['proven', 'unclaimed'])
    assert.equal(run.flakiness, 'not-recorded')
    // Sealed: the record has an integrity entry, and a change to it is found.
    const file = join(runsDir(p.ctx), '1.json')
    assert.deepEqual(readRun(p.ctx), JSON.parse(readFileSync(file, 'utf8')))
    assert.equal(p.ctx.integrity.verify({ restore: false }).ok, true)
    writeFileSync(file, readFileSync(file, 'utf8').replace('"wrong"', '"works"'))
    const verified = p.ctx.integrity.verify({ restore: false })
    assert.equal(verified.ok, false)
    assert.deepEqual(verified.violations.map((v) => [v.path, v.reason]), [['audits/requirements/1.json', 'modified']])
    // A run that ratchet did not write, planted beside the real ones, is a violation too (review).
    writeFileSync(file, JSON.stringify(run))
    p.ctx.integrity.trust()
    writeFileSync(join(runsDir(p.ctx), '2.json'), JSON.stringify({ ...run, n: 2, acceptedTotal: 999 }))
    const planted = p.ctx.integrity.verify({ restore: false }).violations.map((v) => [v.path, v.reason])
    assert.ok(planted.some(([path, reason]) => path === 'audits/requirements/2.json' && reason === 'unsealed'), JSON.stringify(planted))
    // Journaled once, with the counts and the run's number.
    const [event] = p.events('audit.requirements')
    assert.deepEqual({ n: event.n, trigger: event.trigger, counts: event.counts, unlinked: event.unlinked, rerun: event.rerun }, {
      n: 1, trigger: 'command', counts: run.counts, unlinked: 0, rerun: 3,
    })
  })

  test('a later run keeps results while the tip stands, re-runs when it moves, and says what changed', async () => {
    const p = await plantedProject()
    await moveTip(p, { 'src/c.txt': 'broken again\n' })
    const first = (await runRequirementAudit(p.ctx)).run
    // Same tip, nothing re-run: C's failure on it is still known.
    const second = (await runRequirementAudit(withConfig(p, { requirementAudit: { rerun: 0 } }))).run
    assert.equal(second.n, 2)
    assert.equal(row(second, 'RC').status, 'wrong')
    assert.deepEqual(second.changes, { since: 1, status: [] })
    // The tip moves and C is fixed there: without a re-run, a result of the old tip says nothing about the new one.
    await moveTip(p, { 'src/c.txt': 'fixed\n' })
    const third = (await runRequirementAudit(withConfig(p, { requirementAudit: { rerun: 0 } }))).run
    assert.equal(row(third, 'RC').statements[0].proofs[0].onTip, null)
    assert.equal(row(third, 'RC').status, 'works')
    // With re-runs, the proof that failed before goes first.
    const fourth = (await runRequirementAudit(withConfig(p, { requirementAudit: { rerun: 1 } }))).run
    assert.equal(row(fourth, 'RC').statements[0].proofs[0].onTip.state, 'pass')
    assert.equal(row(fourth, 'RA').statements[0].proofs[0].onTip, null)
    assert.deepEqual(first.changes, { since: null, status: [] })
    assert.deepEqual(third.changes, { since: 2, status: [{ id: 'RC', from: 'wrong', to: 'works' }] })
    assert.deepEqual(runNumbers(p.ctx), [1, 2, 3, 4])
    assert.match(runLines(fourth).join('\n'), /RB partly: 1 of 2 statements proven; #2 unclaimed/)
    assert.equal(digestLine(third, '1 min ago'), 'Requirements (audit 3, 1 min ago): 2 works, 1 partly, 1 open, 0 wrong, 1 no task yet; since audit 2: RC wrong → works.')
  })

  test('criterion 6: off by default; a cycle with the defaults makes no run; the schedule counts accepted tasks and busy cycles', async () => {
    const p = await startProject({ files: FILES, agents: { w: WORKER }, config: { mission: { enforce: false, requirements: MISSION, minimumHours: 0 } } })
    await p.addTask({ id: 'A', requirements: ['RA'], acceptance: ['RA one', 'RA two'], check: checkOf('a') })
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    assert.deepEqual(p.events('audit.requirements'), [])
    assert.equal(existsSync(runsDir(p.ctx)), false)
    const tasks = [p.task('A')]
    assert.equal(requirementAuditDue(p.ctx, { state: loadState(p.ctx), tasks }), false)
    // Count nothing either: the state stays as it was.
    countActiveTick(p.ctx, loadState(p.ctx))
    assert.equal(loadState(p.ctx).requirementAudit, undefined)
    const accepted = withConfig(p, { requirementAudit: { everyAccepted: 1 } })
    assert.equal(requirementAuditDue(accepted, { state: loadState(p.ctx), tasks }), true)
    await runRequirementAudit(accepted, { trigger: 'schedule' })
    assert.equal(requirementAuditDue(accepted, { state: loadState(p.ctx), tasks }), false, 'nothing accepted since the run')
    const ticks = withConfig(p, { requirementAudit: { everyTicks: 2 } })
    const state = loadState(p.ctx)
    countActiveTick(ticks, state, 1)
    // A cycle that started no try is not counted (review: an audit never makes itself due).
    countActiveTick(ticks, state, 0)
    assert.equal(requirementAuditDue(ticks, { state, tasks }), false)
    countActiveTick(ticks, state, 2)
    assert.equal(requirementAuditDue(ticks, { state: loadState(p.ctx), tasks }), true)
    await runRequirementAudit(ticks, { trigger: 'schedule', state })
    assert.equal(loadState(p.ctx).requirementAudit.activeTicks, 0)
  })
})

describe('the schedule in the cycle (FL-4)', () => {
  test('a cycle that accepts the everyAccepted-th task runs the audit after its work, and the next cycle does not', async () => {
    const p = await startProject({
      files: FILES,
      agents: { w: WORKER },
      config: { mission: { enforce: false, requirements: MISSION, minimumHours: 0 }, requirementAudit: { everyAccepted: 1 } },
    })
    await p.addTask({ id: 'A', requirements: ['RA'], acceptance: ['RA one', 'RA two'], check: checkOf('a') })
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    const [event] = p.events('audit.requirements')
    assert.deepEqual([event.n, event.trigger, event.counts.works], [1, 'schedule', 1])
    assert.equal(readRun(p.ctx).acceptedTotal, 1)
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    assert.equal(p.events('audit.requirements').length, 1)
  })
})

describe('in the cycle, after review (FL-4)', () => {
  test('everyTicks counts cycles that started a try; an idle cycle stays idle and audits nothing', async () => {
    const p = await startProject({
      files: FILES,
      agents: { w: WORKER },
      config: { mission: { enforce: false, requirements: MISSION, minimumHours: 0 }, requirementAudit: { everyTicks: 1 } },
    })
    await p.addTask({ id: 'A', requirements: ['RA'], acceptance: ['RA one', 'RA two'], check: checkOf('a') })
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    assert.equal(loadState(p.ctx).requirementAudit.activeTicks, 1)
    for (let i = 0; i < 3; i += 1) assert.equal(await p.tick(), 0, p.logs.join('\n'))
    assert.deepEqual(p.events('audit.requirements'), [], 'idle cycles never run the audit, however often they come')
    await p.addTask({ id: 'B', requirements: ['RB'], acceptance: ['RB one'], check: checkOf('b') })
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    assert.equal(p.events('audit.requirements').length, 1)
  })

  test('a run that fails is contained: the cycle goes on, and the run is due again only at the next step', async () => {
    const p = await startProject({
      files: FILES,
      agents: { w: WORKER },
      env: { RATCHET_TEST: '1', RATCHET_FAULT: 'requirement-audit:throw' },
      config: { mission: { enforce: false, requirements: MISSION, minimumHours: 0 }, requirementAudit: { everyAccepted: 1 } },
    })
    await p.addTask({ id: 'A', requirements: ['RA'], acceptance: ['RA one', 'RA two'], check: checkOf('a') })
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    assert.equal(p.task('A').status, 'accepted')
    assert.deepEqual(p.events('audit.requirements'), [])
    assert.match(p.logs.join('\n'), /the requirement audit failed and was skipped: fault injected at requirement-audit/)
    assert.equal(loadState(p.ctx).requirementAudit.failedAcceptedTotal, 1)
    assert.equal(requirementAuditDue(p.ctx, { state: loadState(p.ctx), tasks: [p.task('A')] }), false)
    assert.deepEqual(p.events('tick.error'), [])
  })

  test(`only the newest ${KEEP_RUNS} runs are kept, the older removed through the integrity manifest`, async () => {
    const p = await startProject({ files: FILES, agents: { w: WORKER }, config: { mission: { enforce: false, requirements: MISSION, minimumHours: 0 } } })
    for (let i = 0; i < KEEP_RUNS + 2; i += 1) await runRequirementAudit(p.ctx)
    const numbers = runNumbers(p.ctx)
    assert.equal(numbers.length, KEEP_RUNS)
    assert.deepEqual([numbers[0], numbers.at(-1)], [3, KEEP_RUNS + 2])
    assert.equal(p.ctx.integrity.verify({ restore: false }).ok, true)
  })
})

describe("the auditor's part (FL-4)", () => {
  /** A scripted auditor that writes `files` in its directory (a proposed task's contract files), then `lines`. */
  const auditorAgent = (lines, files) => `note('prompt', JSON.stringify(prompt)); for (const [rel, text] of Object.entries(${JSON.stringify(files)})) write(rel, text); out('requirements', ${JSON.stringify({ lines })})`
  const withAuditor = (lines, files = {}) => ({
    agents: { a: auditorAgent(lines, files) },
    config: { roles: { auditor: 'a' }, requirementAudit: { rerun: 0, auditor: true, maxProposals: 2 } },
  })

  test('criterion 3: a line is kept only when the ledger agrees; an invented missing proof is refused and journaled', async () => {
    const p = await plantedProject(withAuditor([
      // RA works: there is nothing missing to report.
      { requirement: 'RA', statements: [0], missing: 'RA one is proven by nothing', task: null },
      // RB's first statement is proven by B: an invented missing proof.
      { requirement: 'RB', statements: [0, 1], missing: 'neither RB statement is proven', task: null },
      { requirement: 'RB', statements: [1], missing: 'RB two is claimed by no accepted task.', task: null },
      { requirement: 'RZ', statements: [0], missing: 'no such requirement', task: null },
    ]))
    const run = (await runRequirementAudit(p.ctx, { auditor: (input) => completeTable(p.ctx, input) })).run
    // The auditor was shown the partly requirement only, and changed no status.
    const prompt = p.notes('a', 'prompt').join('\n')
    assert.match(prompt, /### RB/)
    assert.doesNotMatch(prompt, /### RA/)
    // The trial's finding: a real auditor listed a contract file without writing it; the prompt says to create them.
    assert.match(prompt, /CREATE them in this directory/)
    assert.deepEqual(statuses(run), { RA: 'works', RB: 'partly', RC: 'works', RD: 'open', RE: 'noTask' })
    assert.equal(row(run, 'RB').missing, 'RB two is claimed by no accepted task.')
    assert.equal(row(run, 'RA').missing, null)
    assert.deepEqual(run.auditor, { runner: 'a', result: 'ok', kept: 1, refused: 3, proposed: [] })
    const refused = p.events('audit.requirements.refused').map((event) => [event.requirement, event.statements, event.reason])
    assert.deepEqual(refused, [
      ['RA', [0], 'the requirement is works, not partly'],
      ['RB', [0, 1], 'statement 0 is proven by check:B:main'],
      ['RZ', [0], 'no such requirement in the table'],
    ])
  })

  test('criterion 4: a proposed task goes through the contract gate with origin auditor, cites its requirement, and closes the row once accepted', async () => {
    const task = {
      title: 'Prove RB two',
      goal: 'Make the second statement of RB hold and prove it',
      acceptance: ['RB two'],
      check: { cmd: 'sh test/rb2-check.sh', timeoutSec: 10 },
      contractFiles: ['test/rb2-check.sh'],
      requirements: ['RB'],
    }
    const setup = withAuditor(
      [{ requirement: 'RB', statements: [1], missing: 'RB two is claimed by no accepted task.', task }],
      { 'test/rb2-check.sh': 'grep -qx fixed src/rb2.txt\n' },
    )
    // Even where planned tasks need no approval, the auditor's does (review: the role that reported a gap does not close it unseen).
    const p = await plantedProject({ ...setup, config: { ...setup.config, plan: { approval: 'contract-gate' } } })
    const first = (await runRequirementAudit(p.ctx, { auditor: (input) => completeTable(p.ctx, input) })).run
    const [proposed] = first.auditor.proposed
    assert.equal(row(first, 'RB').proposed, proposed)
    // Admitted, and waiting for a person's approval although plan.approval is "contract-gate".
    const stored = p.task(proposed)
    assert.deepEqual([stored.origin, stored.status, stored.requirements, stored.acceptance], ['auditor', 'proposed', ['RB'], ['RB two']])
    assert.equal(p.events('task.contract').find((event) => event.taskId === proposed).result, 'admitted')
    assert.deepEqual(p.events('audit.requirements')[0].proposed, [proposed])
    // A second run proposes nothing more for RB while that task is open.
    const second = (await runRequirementAudit(p.ctx, { auditor: (input) => completeTable(p.ctx, input) })).run
    assert.deepEqual(second.auditor.proposed, [])
    assert.match(p.events('audit.requirements.refused').at(-1).reason, /still open/)
    // The person approves it, the worker does it, and the next run shows RB works.
    assert.equal((await approveTask(p.ctx, proposed)).status, 'ready')
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    assert.equal(p.task(proposed).status, 'accepted', p.logs.join('\n'))
    const third = (await runRequirementAudit(p.ctx, { auditor: (input) => completeTable(p.ctx, input) })).run
    assert.equal(row(third, 'RB').status, 'works')
    assert.deepEqual(row(third, 'RB').statements[1].claimedBy, [proposed])
  })
})
