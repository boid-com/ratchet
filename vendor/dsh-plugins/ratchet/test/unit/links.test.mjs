/**
 * FL-14, planned work names its requirements and accepted work can be linked to them (FLOW.md F14). With
 * `requirementLinks.mode: "ask"` the planner is shown the requirements and asked to name them; a handed-back
 * claim (F12) tells apart what accepted work may serve (link it) from what none does (plan it); links are
 * claims the requirement audit judges by F4's rules: a link to a check that holds proves its statement, one to
 * a check failing on the tip does not, a bad link is refused on its own. Off, nothing of this exists.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { plannerPrompt } from '../../src/brief.mjs'
import { CAPABILITIES } from '../../src/cli.mjs'
import { submitTasks } from '../../src/contract.mjs'
import { integrationRef } from '../../src/ledger.mjs'
import { loadLinks } from '../../src/links.mjs'
import { readRun } from '../../src/requirement-audit.mjs'
import { requirementTable } from '../../src/requirement-table.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const requirement = (acceptance, terms) => ({ source: 'GOAL', disposition: 'required', acceptance, checks: [], terms })
const MISSION = { RA: requirement(['RA one'], ['a.txt']), RB: requirement(['RB one'], ['b.txt']), RC: requirement(['RC one'], ['c.txt']) }
const FILES = { 'src/a.txt': 'broken\n', 'src/b.txt': 'broken\n', 'test/keep.txt': 'kept\n' }
const WORKER = String.raw`write(prompt.includes('fix a.txt') ? 'src/a.txt' : 'src/b.txt', 'fixed\n')`
/**
 * Plan 1 is a first plan that names no requirement, as FL-10's did; plan 2 says the goal is met; plan 3
 * answers the hand-back with links only (one of them bad); later plans propose nothing.
 */
const PLANNER = String.raw`const n = bump()
const planned = (name) => ({ title: 'fix ' + name + '.txt', goal: 'src/' + name + '.txt says fixed', acceptance: ['src/' + name + '.txt says fixed'],
  check: { cmd: 'sh test/' + name + '.check.sh', timeoutSec: 30 }, contractFiles: ['test/' + name + '.check.sh'], protected: [], scope: [], deps: [], priority: 100 })
if (n === 1) {
  for (const name of ['a', 'b']) write('test/' + name + '.check.sh', 'grep -qx fixed src/' + name + '.txt\n')
  out('plan', { tasks: [planned('a'), planned('b')] })
} else if (n === 3) {
  const id = (name) => (new RegExp('(T\\d+)[^\\n]*fix ' + name + '\\.txt').exec(prompt) || [])[1] || 'unknown'
  out('plan', { tasks: [], links: [
    { task: id('a'), requirement: 'RA', statements: [1], reason: 'its check reads src/a.txt' },
    { task: id('b'), requirement: 'RB', statements: [1], reason: 'its check reads src/b.txt' },
    { task: id('a'), requirement: 'RC', statements: [2], reason: 'a statement RC does not have' },
  ] })
} else out('plan', { tasks: [] })`

async function linkProject(requirementLinks, { goalClaims = { mode: 'check', handbacks: 2 } } = {}) {
  const p = await startProject({
    files: FILES,
    agents: { w: WORKER, p: PLANNER },
    config: {
      roles: { planner: 'p' },
      plan: { auto: true, autoWhenEmpty: true, approval: 'contract-gate' },
      mission: { enforce: false, requirements: MISSION, minimumHours: 0 },
      requirementAudit: { rerun: 10 },
      goalClaims,
      requirementLinks,
    },
  })
  return p
}

/** Move integration to a commit that breaks src/b.txt again, as a later change would. */
async function breakB(p) {
  const state = loadState(p.ctx)
  const { commit } = await p.ctx.git.buildCommit({ base: state.integration, parents: [state.integration], files: { 'src/b.txt': 'broken again\n' }, message: 'a later change' })
  await p.ctx.git.updateRef(integrationRef(p.ctx.config), commit, state.integration)
  saveState(p.ctx, { ...state, integration: commit })
}

/** Plans 1 to 3: the first plan, both tasks accepted and a claim handed back, B broken, the links. */
async function runToLinks(p) {
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.deepEqual(p.tasks().map((task) => [task.title, task.status]), [['fix a.txt', 'accepted'], ['fix b.txt', 'accepted']], p.logs.join('\n'))
  await breakB(p)
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.equal(p.counter('p'), 3)
}

const statuses = (run) => Object.fromEntries(run.requirements.map((row) => [row.id, row.status]))
const plannerPrompts = (p) => p.prompts('p').map((entry) => entry.prompt)

describe('requirement links (FL-14)', () => {
  test('ask: the first plan is asked to name requirements; a handed-back claim is answered by links; the audit proves one, finds the other failing, and refuses a bad one', async () => {
    const p = await linkProject({ mode: 'ask' })
    await runToLinks(p)
    const [a, b] = p.tasks().map((task) => task.id)

    // The first plan's prompt names every requirement with its statements numbered.
    const [first, second, third] = plannerPrompts(p)
    assert.match(first, /## Requirements\n\nThe project states 3 requirements\. Every task names in "requirements" the ids it serves/)
    assert.ok(first.includes('- RA:\n  1. RA one\n- RB:\n  1. RB one\n- RC:\n  1. RC one\n'), first)
    assert.ok(first.includes('"links": [{ "task": "T0010", "requirement": "API-1", "statements": [1, 2]'))
    assert.ok(second.includes('## Requirements'))
    // The plan's record keeps what each task said it serves: here nothing, and no reason either (asked, not refused).
    const planOne = JSON.parse(readFileSync(join(p.ctx.paths.planDir(1), 'result.json'), 'utf8'))
    assert.deepEqual(planOne.tasks.map((task) => [task.admitted, task.requirements, task.noRequirement]), [[true, [], undefined], [true, [], undefined]])
    // Plan 3 linked and admitted nothing; its record names what it linked and what was refused.
    const planThree = JSON.parse(readFileSync(join(p.ctx.paths.planDir(3), 'result.json'), 'utf8'))
    assert.deepEqual([planThree.result, planThree.links.made, planThree.links.refused.length], ['goal-claimed', [1, 2], 1])

    // The hand-back tells link from plan.
    assert.ok(third.includes(`Accepted work may serve these: link each statement a task's check proves; plan what no accepted task proves.\n- RA (noTask), maybe served by ${a} "fix a.txt":\n  1. RA one (unclaimed)\n- RB (noTask), maybe served by ${b} "fix b.txt":\n  1. RB one (unclaimed)\nNo accepted work serves these: plan them.\n- RC (noTask):\n  1. RC one (unclaimed)`), third)

    // Two links made by the planner in plan 3, one refused on its own.
    assert.deepEqual(loadLinks(p.ctx).map((link) => [link.n, link.taskId, link.requirement, link.statements, link.by, link.plan]), [[1, a, 'RA', [1], 'planner', 3], [2, b, 'RB', [1], 'planner', 3]])
    assert.deepEqual(p.events('requirement.linked').map((event) => [event.n, event.taskId, event.requirement]), [[1, a, 'RA'], [2, b, 'RB']])
    const [refused] = p.events('requirement.link.refused')
    assert.deepEqual([refused.taskId, refused.requirement, refused.by], [a, 'RC', 'planner'])
    assert.match(refused.reason, /statements are numbers from 1 to 1/)

    // The claim's audit judges the links by F4's rules: A's check holds, B's fails on the tip.
    const run = readRun(p.ctx, 'last')
    assert.equal(run.trigger, 'goal-claim')
    assert.deepEqual(statuses(run), { RA: 'works', RB: 'wrong', RC: 'noTask' })
    const ra = run.requirements.find((row) => row.id === 'RA').statements[0]
    assert.deepEqual([ra.status, ra.claimedBy, ra.links], ['proven', [a], [{ task: a, n: 1, by: 'planner' }]])
    assert.equal(run.requirements.find((row) => row.id === 'RB').statements[0].status, 'failing')
    assert.equal(run.unlinked.count, 0)
    assert.deepEqual(p.events('plan.claim').map((event) => [event.decision, event.gaps]), [['handed-back', ['RA', 'RB', 'RC']], ['handed-back', ['RB', 'RC']]])

    // A link marks nothing met and changes no task.
    assert.deepEqual(p.tasks().map((task) => [task.id, task.status, task.requirements ?? []]), [[a, 'accepted', []], [b, 'accepted', []]])

    // The owner's question says how much rests on links.
    await p.tick()
    const [question] = p.escalations().filter((escalation) => escalation.kind === 'goal-claim')
    assert.match(question.question, /says: 1 works, 1 wrong, 1 noTask; not working yet: RB, RC, shown to the planner 2 times\. 1 of the proven statements are proven through links to accepted work \("ratchet link list"\): a link says which check to read, not that the check tests the statement\. Is the goal met, or what is missing\?$/)

    // A person links and withdraws through the CLI.
    const added = p.run(['link', 'add', b, 'RC', '1', '--reason', 'its check also covers c', '--json'])
    assert.equal(added.code, 0, added.stderr)
    assert.equal(JSON.parse(added.stdout).made[0].by, 'human')
    const bad = p.run(['link', 'add', 'T9999', 'RC', '1', '--reason', 'no such task'])
    assert.notEqual(bad.code, 0)
    assert.match(bad.stderr, /no task T9999/)
    assert.equal(p.run(['link', 'drop', '3']).code, 0)
    assert.deepEqual(JSON.parse(p.run(['link', 'list', '--json']).stdout).links.map((link) => link.n), [1, 2])
    assert.deepEqual(p.events('requirement.unlinked').map((event) => [event.n, event.by]), [[3, 'human']])
  })

  test('off: no requirements in the prompt, links in a plan are ignored, the hand-back is F12\'s, and `ratchet link add` refuses', async () => {
    const p = await linkProject({ mode: 'off' })
    await runToLinks(p)
    const prompts = plannerPrompts(p)
    assert.ok(prompts.every((prompt) => !prompt.includes('## Requirements')))
    assert.ok(prompts[2].includes('Plan tasks for these requirements, each naming in `requirements` the ids it serves.'))
    assert.ok(!prompts[2].includes('Accepted work may serve these'))
    assert.equal(existsSync(p.ctx.paths.links()), false)
    assert.equal(p.events('requirement.linked').length + p.events('requirement.link.refused').length, 0)
    assert.deepEqual(statuses(readRun(p.ctx, 'last')), { RA: 'noTask', RB: 'noTask', RC: 'noTask' })
    const refused = p.run(['link', 'add', p.tasks()[0].id, 'RA', '1', '--reason', 'x'])
    assert.notEqual(refused.code, 0)
    assert.match(refused.stderr, /requirementLinks\.mode "ask"/)
  })

  test('a statement linked to a reviewed task is at most `checked`, and says why; the task\'s own statement stays `reviewed`', () => {
    const requirements = [{ id: 'R1', from: 'mission', disposition: 'required', source: '', acceptance: ['own words', 'linked words'], checks: [] }]
    const tasks = [{ id: 'A', status: 'accepted', acceptance: ['own words'], check: { cmd: 'a' }, accepted: { commit: 'c1' } }]
    const table = requirementTable({
      requirements, tasks, receipts: new Map([['A', { attempt: 1, check: { state: 'pass' } }]]), tip: null, assurance: () => 'reviewed',
      links: [{ n: 1, taskId: 'A', requirement: 'R1', statements: [2], by: 'planner' }],
    })
    const [own, linked] = table.requirements[0].statements
    assert.deepEqual([own.status, own.assurance, own.capped], ['proven', 'reviewed', undefined])
    assert.deepEqual([linked.status, linked.assurance, linked.capped], ['proven', 'checked', 'linked after acceptance; not reviewed for this statement'])
    assert.equal(table.requirements[0].status, 'works', 'checked holds (F4): the cap lowers the level, not the proof')
  })

  test('ask without goal claims: a plan that only links is `linked`, a plan that worked, not a failure', async () => {
    const p = await linkProject({ mode: 'ask' }, { goalClaims: { mode: 'off' } })
    await runToLinks(p)
    assert.deepEqual(p.events('plan.result').map((event) => event.result), ['admitted', 'none-admitted', 'linked'])
    assert.equal(loadState(p.ctx).roleFailures.plan, 0, 'the linking plan reset the count the empty one raised')
    assert.equal(loadLinks(p.ctx).length, 2)
  })

  test('the table: no links is the table as before; a link to a self-graded task proves nothing; a link to work not accepted claims nothing', () => {
    const requirements = [{ id: 'R1', from: 'mission', disposition: 'required', source: '', acceptance: ['one', 'two'], checks: [] }]
    const receipt = { attempt: 1, check: { state: 'pass' } }
    const tasks = [
      { id: 'A', status: 'accepted', acceptance: ['other words'], check: { cmd: 'a' }, accepted: { commit: 'c1' } },
      { id: 'S', status: 'accepted', acceptance: ['more words'], check: { cmd: 's' }, flags: ['self-graded'], accepted: { commit: 'c2' } },
      { id: 'Q', status: 'ready', acceptance: ['words'], check: { cmd: 'q' } },
    ]
    const input = { requirements, tasks, receipts: new Map([['A', receipt], ['S', receipt]]), tip: null }
    assert.deepEqual(requirementTable({ ...input, links: [] }), requirementTable(input))
    const table = requirementTable({
      ...input,
      links: [
        { n: 1, taskId: 'A', requirement: 'R1', statements: [1], by: 'planner' },
        { n: 2, taskId: 'S', requirement: 'R1', statements: [2], by: 'planner' },
        { n: 3, taskId: 'Q', requirement: 'R1', statements: [2], by: 'human' },
      ],
    })
    const [row] = table.requirements
    assert.deepEqual(row.statements.map((statement) => [statement.status, statement.claimedBy]), [['proven', ['A']], ['unproven', ['S']]])
    assert.equal(row.status, 'partly')
    assert.deepEqual(row.tasks, { accepted: ['A', 'S'], open: ['Q'] })
  })

  test('the contract gate says a check that loads a directory loads a directory, not that a file is missing', async () => {
    // NODE_TEST_CONTEXT, set by this test runner, would make the inner `node --test` report to it and pass.
    const p = await startProject({ files: { 'test/server/a.test.mjs': "import test from 'node:test'\ntest('a', () => {})\n", 'package.json': '{ "type": "module" }\n' } })
    const [result] = await submitTasks(p.ctx, [{ id: 'D', title: 'serve', goal: 'serve it', acceptance: ['served'], check: { cmd: `env -u NODE_TEST_CONTEXT ${JSON.stringify(process.execPath)} --test test/server/`, timeoutSec: 60 } }], { origin: 'human' })
    assert.equal(result.result, 'check-broken-import')
    assert.match(result.detail, /^the check fails because it loads the directory test\/server as a module, which no change can make work: name the test files instead \(for node --test, the files or a quoted glob such as "test\/server\/\*\.test\.mjs"\)$/)
  })

  test('the planner prompt without requirements is the prompt as before; the capability is reported', () => {
    const base = { goal: 'g', decisions: '', taskTable: '(none)', maxTasks: 4 }
    assert.equal(plannerPrompt({ ...base, requirements: null }), plannerPrompt(base))
    assert.ok(CAPABILITIES.includes('requirements.links'))
  })
})
