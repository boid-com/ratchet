import assert from 'node:assert/strict'
import { sampleRequirements } from '../fixtures/synthetic.mjs'
import { describe, test } from 'node:test'
import { requirementTrace } from '../../src/discovery.mjs'
import { rerunOrder } from '../../src/requirement-audit.mjs'
import { cleanSentence, requirementAuditorPrompt } from '../../src/requirement-auditor.mjs'
import { validateStructured } from '../../src/structured.mjs'
import {
  changesSince, hasWord, proofKey, requirementStatus, requirementTable, requirementsOf, statementLabels, statementStatus,
} from '../../src/requirement-table.mjs'

/**
 * FL-4 (FLOW.md F4.2, F4.3): the requirement table, built from the ledger alone, without any model.
 */
const TIP = 'a'.repeat(40)
const OLD = 'b'.repeat(40)

/** An accepted task whose check passed at acceptance. */
function accepted(id, requirements, acceptance, { extraChecks = [], element = undefined } = {}) {
  return {
    id, status: 'merged', title: `task ${id}`, requirements, acceptance, element,
    check: { cmd: `sh test/${id}.sh`, timeoutSec: 60 }, extraChecks,
    accepted: { commit: OLD, tree: 't', base: 'b', at: '2026-11-19T00:00:00Z', receipt: `evidence/${id}/1/gate.json` },
  }
}
const receipt = (state = 'pass', extra = []) => ({ attempt: 1, check: { cmd: 'x', state }, extraChecks: extra })

const MISSION = {
  RA: { source: 'A', disposition: 'required', acceptance: ['RA one', 'RA two'], checks: [], terms: [] },
  RB: { source: 'B', disposition: 'required', acceptance: ['RB one', 'RB two'], checks: [], terms: [] },
  RC: { source: 'C', disposition: 'required', acceptance: ['RC one'], checks: [], terms: [] },
  RD: { source: 'D', disposition: 'required', acceptance: ['RD one'], checks: [], terms: [] },
  RE: { source: 'E', disposition: 'required', acceptance: ['RE one'], checks: [], terms: [] },
  RX: { source: 'X', disposition: 'excluded', acceptance: [], checks: [], terms: ['never'] },
}

function fivePlantedStates({ flakyCheck = null } = {}) {
  const tasks = [
    accepted('T1', ['RA'], ['RA one', 'RA two']),
    accepted('T2', ['RB'], ['RB one']),
    accepted('T3', ['RC'], ['RC one']),
    { id: 'T4', status: 'ready', title: 'task T4', requirements: ['RD'], acceptance: ['RD one'], check: { cmd: 'sh t4.sh' }, extraChecks: [], accepted: null },
    { id: 'T5', status: 'superseded', title: 'gone', requirements: ['RE'], acceptance: ['RE one'], check: { cmd: 'x' }, extraChecks: [], accepted: null },
  ]
  return requirementTable({
    requirements: requirementsOf({ mission: MISSION }),
    tasks,
    receipts: new Map([['T1', receipt()], ['T2', receipt()], ['T3', receipt()]]),
    tip: TIP,
    tipResults: new Map([['check:T3:main', { state: 'fail', commit: TIP, at: 'now' }]]),
    flaky: flakyCheck === null ? null : (proof) => proof.task === flakyCheck,
  })
}

describe('the requirement table (FL-4)', () => {
  test('criterion 1: five requirements in known states get exactly those five statuses, without any model', () => {
    const table = fivePlantedStates()
    assert.deepEqual(Object.fromEntries(table.requirements.map((row) => [row.id, row.status])), {
      RA: 'works', RB: 'partly', RC: 'wrong', RD: 'open', RE: 'noTask',
    })
    assert.deepEqual(table.counts, { works: 1, partly: 1, open: 1, wrong: 1, noTask: 1 })
    // Why: RB's second statement is claimed by nothing; RC's proof failed on the tip; the excluded RX is no row.
    const rb = table.requirements.find((row) => row.id === 'RB')
    assert.deepEqual(rb.statements.map((s) => s.status), ['proven', 'unclaimed'])
    const rc = table.requirements.find((row) => row.id === 'RC')
    assert.equal(rc.statements[0].status, 'failing')
    assert.deepEqual(rc.statements[0].proofs[0].onTip, { state: 'fail', commit: TIP, at: 'now' })
    assert.equal(rc.statements[0].proofs[0].atAcceptance.state, 'pass')
    assert.equal(table.requirements.some((row) => row.id === 'RX'), false)
    // A superseded task links nothing: RE has no task.
    assert.deepEqual(table.requirements.find((row) => row.id === 'RE').tasks, { accepted: [], open: [] })
  })

  test('criterion 2: a statement proven only by a check with an open flaky record is flaky, and its requirement partly', () => {
    const table = fivePlantedStates({ flakyCheck: 'T1' })
    const ra = table.requirements.find((row) => row.id === 'RA')
    assert.equal(ra.status, 'partly')
    assert.deepEqual(ra.statements.map((s) => s.status), ['flaky', 'flaky'])
    assert.equal(ra.statements[0].proofs[0].flaky, true)
    // Without F8, flaky is unknown (null) and the pass counts.
    const without = fivePlantedStates()
    assert.equal(without.requirements.find((row) => row.id === 'RA').statements[0].proofs[0].flaky, null)
  })

  test('an extra check tied to a statement proves that statement; the task check proves the rest', () => {
    const task = accepted('T1', ['RA'], ['RA one', 'RA two'], { extraChecks: [{ id: 'E1', acceptance: 1, cmd: 'sh e1.sh', timeoutSec: 60, origin: 'planner' }] })
    const table = requirementTable({
      requirements: requirementsOf({ mission: { RA: MISSION.RA } }),
      tasks: [task],
      receipts: new Map([['T1', receipt('pass', [{ id: 'E1', state: 'fail' }])]]),
      tip: TIP,
    })
    const [one, two] = table.requirements[0].statements
    assert.deepEqual(one.proofs.map((p) => [p.test, p.kind, p.check]), [['check:T1:main', 'task-check', 'check']])
    assert.deepEqual(two.proofs.map((p) => [p.test, p.kind, p.check, p.atAcceptance.state]), [['check:T1:E1', 'extra-check', 'E1', 'fail']])
    assert.equal(proofKey({ kind: 'mission-check', requirement: 'RM', index: 1 }), 'mission:RM:1')
    assert.deepEqual([one.status, two.status], ['proven', 'unproven'])
    assert.equal(table.requirements[0].status, 'partly')
  })

  test('a mission check proves every statement of its requirement on the tip, and fails it there', () => {
    const mission = { RM: { source: 'M', disposition: 'required', acceptance: ['RM one', 'RM two'], checks: ['node check.mjs'], terms: [] } }
    const evidence = (state) => ({ commit: TIP, at: 'then', requirements: { RM: { state, checks: [{ cmd: 'node check.mjs', state }] } } })
    const table = (state, commit = TIP) => requirementTable({
      requirements: requirementsOf({ mission }), tasks: [], tip: TIP, missionEvidence: { ...evidence(state), commit },
    }).requirements[0]
    assert.equal(table('pass').status, 'works')
    assert.equal(table('fail').status, 'wrong')
    // Evidence of another commit says nothing about the tip.
    assert.equal(table('pass', OLD).status, 'noTask')
    assert.deepEqual(table('pass', OLD).statements.map((s) => s.status), ['unproven', 'unproven'])
  })

  test('discovery statements are claimed by their label, also when the task names the label itself; labels follow requirementTrace', () => {
    const plan = {
      revision: 3,
      requirements: [
        { id: 'R07', disposition: 'required', source: 'LEVELS', acceptance: ['R07-08: an optional route', 'R07-09: coins guide movement', 'R07-10: a final challenge'] },
        { id: 'R10', disposition: 'required', source: 'COINS', acceptance: ['R10-08: coins count'] },
      ],
      elements: [{ id: 'platformer', requirements: ['R07', 'R10'] }],
    }
    const tasks = [
      accepted('T66', ['R07', 'R10'], ['R07-08 / M10-J-E slice: the route', 'R07-09 and R10-08 slice: coins'], { element: 'platformer' }),
      accepted('T70', ['R07-10'], ['a final challenge exists'], { element: 'platformer' }),
      // Not in an element that lists R07: links nothing, as requirementTrace says.
      accepted('T71', ['R07'], ['R07-08: route'], { element: 'other' }),
    ]
    const table = requirementTable({
      requirements: requirementsOf({ plan }), elements: plan.elements, tasks, tip: TIP,
      receipts: new Map(tasks.map((task) => [task.id, receipt()])),
    })
    const r07 = table.requirements.find((row) => row.id === 'R07')
    assert.deepEqual(r07.statements.map((s) => [s.label, s.claimedBy, s.status]), [
      ['R07-08', ['T66'], 'proven'], ['R07-09', ['T66'], 'proven'], ['R07-10', ['T70'], 'proven'],
    ])
    assert.equal(r07.status, 'works')
    assert.equal(table.requirements.find((row) => row.id === 'R10').statements[0].claimedBy.join(), 'T66')
    assert.deepEqual(table.unlinked.tasks.map((task) => task.id), ['T71'])
    assert.equal(hasWord('R07-080: other', 'R07-08'), false)
    assert.equal(hasWord('see R07-08.', 'R07-08'), true)
    assert.equal(hasWord('R07', ''), false)
    // A shared label, or one that is a requirement id, is no label.
    const shared = statementLabels([{ id: 'A', acceptance: ['L1: x'] }, { id: 'B', acceptance: ['L1: y', 'A: z'] }])
    assert.deepEqual([...shared.keys()], [])
  })

  test('criterion 5: tasks that name no requirement are listed as work that serves none, with their count', () => {
    const tasks = [
      accepted('T1', ['RA'], ['RA one']),
      accepted('T2', [], ['something useful']),
      { id: 'T3', status: 'ready', title: 'open, no requirement', requirements: [], acceptance: [], check: { cmd: 'x' }, extraChecks: [], accepted: null },
      { id: 'T4', status: 'rejected', title: 'rejected', requirements: [], acceptance: [], check: { cmd: 'x' }, extraChecks: [], accepted: null },
      accepted('T5', ['NOPE'], ['names an unknown requirement']),
    ]
    const table = requirementTable({ requirements: requirementsOf({ mission: { RA: MISSION.RA } }), tasks, tip: TIP })
    assert.equal(table.unlinked.count, 3)
    assert.deepEqual(table.unlinked.tasks.map((task) => [task.id, task.status]), [['T2', 'merged'], ['T3', 'ready'], ['T5', 'merged']])
  })

  test("criterion 5 on a generated ledger: 36 tasks serve no stated requirement, as requirementTrace counts them", () => {
    const fixture = sampleRequirements()
    const tasks = fixture.tasks.map((task) => ({ ...task, check: { cmd: '' }, accepted: task.accepted ? { commit: OLD } : null }))
    const receipts = new Map(Object.entries(fixture.receipts).map(([id, r]) => [id, {
      attempt: 1, check: { state: r.check }, extraChecks: Object.entries(r.extraChecks).map(([checkId, state]) => ({ id: checkId, state })),
    }]))
    const table = requirementTable({ requirements: requirementsOf({ plan: fixture.plan }), elements: fixture.plan.elements, tasks, receipts, tip: null })
    assert.equal(table.unlinked.count, 36)
    assert.equal(requirementTrace(fixture.plan, fixture.tasks).unlinked.length, 36)
    assert.deepEqual(table.counts, { works: 1, partly: 15, open: 0, wrong: 0, noTask: 4 })
    const statements = table.requirements.flatMap((row) => row.statements)
    assert.deepEqual([statements.length, statements.filter((s) => s.status === 'proven').length, statements.filter((s) => s.status === 'unclaimed').length], [176, 82, 94])
  })

  test('a task proving several statements needs one assurance lookup', () => {
    const row = accepted('A', ['RA'], ['RA one', 'RA two'])
    let calls = 0
    const table = requirementTable({
      requirements: requirementsOf({ mission: { RA: MISSION.RA } }), tasks: [row], tip: TIP,
      receipts: new Map([['A', receipt()]]), assurance: () => { calls += 1; return 'reviewed' },
    })
    assert.equal(calls, 1)
    assert.deepEqual(table.requirements[0].statements.slice(0, 2).map((x) => x.assurance), ['reviewed', 'reviewed'])
  })

  test('F5 assurance: the highest among the tasks whose proof holds, null without F5', () => {
    const tasks = [accepted('T1', ['RA'], ['RA one', 'RA two']), accepted('T2', ['RA'], ['RA one'])]
    const levels = { T1: 'checked', T2: 'reviewed' }
    const base = { requirements: requirementsOf({ mission: { RA: MISSION.RA } }), tasks, tip: TIP, receipts: new Map([['T1', receipt()], ['T2', receipt()]]) }
    const table = requirementTable({ ...base, assurance: (task) => levels[task.id] })
    assert.deepEqual(table.requirements[0].statements.map((s) => s.assurance), ['reviewed', 'checked'])
    assert.deepEqual(requirementTable(base).requirements[0].statements.map((s) => s.assurance), [null, null])
  })

  test('a held-out check is never judged by a re-run on the tip, never re-run, and its command never reaches the auditor', () => {
    const task = accepted('T1', ['RA'], ['RA one', 'RA two'], { extraChecks: [{ id: 'V1', acceptance: 1, cmd: 'sh test/secret-v1.sh', timeoutSec: 60, origin: 'verifier' }] })
    const table = requirementTable({
      requirements: requirementsOf({ mission: { RA: MISSION.RA } }),
      tasks: [task],
      receipts: new Map([['T1', receipt('pass', [{ id: 'V1', state: 'pass' }])]]),
      tip: TIP,
      // A re-run without its held-out file failed ("cannot open test/v1.sh"): it is not taken.
      tipResults: new Map([['check:T1:V1', { state: 'fail', commit: TIP, at: 'now' }]]),
    })
    const proof = table.requirements[0].statements[1].proofs[0]
    assert.deepEqual([proof.test, proof.heldOut, proof.onTip, proof.atAcceptance.state], ['check:T1:V1', true, null, 'pass'])
    assert.equal(table.requirements[0].statements[1].status, 'proven')
    assert.deepEqual(rerunOrder(table, new Map(), TIP, new Map([['T1', task]])).map((entry) => entry.key), ['check:T1:main'])
    const partly = [{ ...table.requirements[0], status: 'partly' }]
    const prompt = requirementAuditorPrompt({ partly, tasks: new Map([['T1', task]]), maxProposals: 1 })
    assert.doesNotMatch(prompt, /secret-v1/)
    assert.match(prompt, /check:T1:V1: a held-out check \(its command is not shown\)/)
  })

  test("the auditor's sentence is one clean line; one malformed task does not void the other lines", () => {
    assert.equal(cleanSentence('two\nlines\u001b[31m and\ttabs  '), 'two lines [31m and tabs')
    const answer = validateStructured('requirements', {
      lines: [
        { requirement: 'RA', statements: [0], missing: 'fine', task: null },
        { requirement: 'RB', statements: [1], missing: 'with a broken task', task: { goal: 'no title', acceptance: ['RB two'], check: {} } },
      ],
    })
    assert.equal(answer.ok, true, answer.problems.join('; '))
    assert.equal(answer.value.lines[0].task, null)
    assert.equal(answer.value.lines[1].task.valid, false)
    assert.match(answer.value.lines[1].task.problems.join('; '), /lines\[1\]\.task\.title/)
  })

  test('the status rules, one by one', () => {
    const proof = (state, { onTip = null, flaky = null } = {}) => ({ atAcceptance: { state }, onTip, flaky })
    assert.equal(statementStatus({ claimedBy: ['T'], proofs: [proof('pass')] }), 'proven')
    assert.equal(statementStatus({ claimedBy: ['T'], proofs: [proof('pass', { onTip: { state: 'fail' } })] }), 'failing')
    // An undetermined run on the tip leaves the result at acceptance standing.
    assert.equal(statementStatus({ claimedBy: ['T'], proofs: [proof('pass', { onTip: { state: 'undetermined' } })] }), 'proven')
    assert.equal(statementStatus({ claimedBy: ['T'], proofs: [proof('pass', { flaky: true })] }), 'flaky')
    assert.equal(statementStatus({ claimedBy: ['T'], proofs: [proof('pass', { flaky: true }), proof('pass')] }), 'proven')
    assert.equal(statementStatus({ claimedBy: ['T'], proofs: [] }), 'unproven')
    assert.equal(statementStatus({ claimedBy: [], proofs: [] }), 'unclaimed')
    const row = (statuses, accepted = [], open = []) => requirementStatus({ statements: statuses.map((status) => ({ status })), tasks: { accepted, open } })
    assert.equal(row([], ['T']), 'works')
    assert.equal(row(['proven', 'flaky'], ['T']), 'partly')
    assert.equal(row(['proven', 'unclaimed']), 'partly')
    assert.equal(row(['unclaimed'], [], ['T']), 'open')
    assert.equal(row(['failing', 'proven'], ['T']), 'wrong')
  })

  test('what changed since the previous run', () => {
    assert.deepEqual(changesSince(null, [{ id: 'A', status: 'works' }]), { since: null, status: [] })
    const previous = { n: 6, requirements: [{ id: 'A', status: 'partly' }, { id: 'B', status: 'works' }] }
    assert.deepEqual(changesSince(previous, [{ id: 'A', status: 'works' }, { id: 'B', status: 'works' }, { id: 'C', status: 'open' }]), {
      since: 6, status: [{ id: 'A', from: 'partly', to: 'works' }, { id: 'C', from: null, to: 'open' }],
    })
  })
})
