/**
 * FL-16, a refused root task does not stop planning (FLOW.md F16). FL-14's first check: a plan's root task was
 * refused at admission (a directory check), its three dependents fell with it, the plan counted as a planner
 * failure, and two such plans asked "what is wrong with the planner runner" though plan 2 had already
 * corrected plan 1. Now such a plan is `refused`: counted on its own (`plan.maxRefusedPlans`), never as a runner
 * failure; the next plan reads every root refusal by task and reason; at the bound the owner is asked what the
 * planner should be told. A planner that really fails still stops as before. Admission is untouched.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, describe, test } from 'node:test'
import { plannerPrompt } from '../../src/brief.mjs'
import { REJECTION_REASONS } from '../../src/contract.mjs'
import { decide } from '../../src/escalations.mjs'
import { refusedTasks } from '../../src/planner.mjs'
import { loadState } from '../../src/state.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const FILES = { 'src/keep.txt': 'kept\n', 'test/keep.txt': 'kept\n' }
const WORKER = String.raw`const m = /make (\w+)/.exec(prompt); write('src/' + m[1] + '.txt', 'fixed\n')`

/**
 * A planner that follows a script, one word per plan: `refused` (a root whose check already passes, so the gate
 * refuses it, and three tasks depending on it), `good` (the same four, with a check that fails until the work
 * is done), `unreadable`, `empty`, `two` (a refused task and one more beyond plan.maxTasks), or `held` (a task whose
 * check also names a protected file the plan does not deliver, so admission holds it as check-missing).
 */
function planner(script) {
  return String.raw`const n = bump()
const script = ${JSON.stringify(script)}
const kind = script[Math.min(n, script.length) - 1]
const task = (name, check, deps = []) => {
  write('test/' + name + '.check.sh', check + '\n')
  return { title: 'make ' + name, goal: 'src/' + name + '.txt says fixed', acceptance: ['src/' + name + '.txt says fixed'],
    check: { cmd: 'sh test/' + name + '.check.sh', timeoutSec: 30 }, contractFiles: ['test/' + name + '.check.sh'], protected: [], scope: [], deps, priority: 100 }
}
const plan = (prefix, rootCheck) => [task(prefix + 'root', rootCheck), ...[1, 2, 3].map((i) => task(prefix + 'dep' + i, 'grep -qx fixed src/' + prefix + 'dep' + i + '.txt', ['#0']))]
if (kind === 'refused') out('plan', { tasks: plan('p' + n, 'exit 0') })
else if (kind === 'good') out('plan', { tasks: plan('ok', 'grep -qx fixed src/okroot.txt') })
else if (kind === 'unreadable') out('plan', { nope: true })
else if (kind === 'two') out('plan', { tasks: [task('p' + n + 'root', 'exit 0'), task('p' + n + 'more', 'exit 1')] })
else if (kind === 'held') out('plan', { tasks: [{ ...task('hroot', 'grep -qx fixed src/hroot.txt'), check: { cmd: 'sh test/hroot.check.sh && sh test/hroot.more.sh', timeoutSec: 30 } }] })
else out('plan', { tasks: [] })`
}

async function planned(script, config = {}) {
  return startProject({
    files: FILES,
    agents: { w: WORKER, p: planner(script) },
    config: { roles: { planner: 'p' }, plan: { auto: true, autoWhenEmpty: true, approval: 'contract-gate' }, tick: { maxAttempts: 4 }, ...config },
  })
}

const results = (p) => p.events('plan.result').map((event) => event.result)
const prompts = (p) => p.prompts('p').map((entry) => entry.prompt)
const kinds = (p) => p.events('escalation.open').map((event) => event.kind)

async function ticks(p, count) {
  for (let i = 0; i < count; i += 1) assert.equal(await p.tick(), 0, p.logs.join('\n'))
}

describe('a refused root task does not stop planning (FL-16)', () => {
  test('two plans each refused at their root, then one admitted: the run goes on; each plan read the refusals before it', async () => {
    const p = await planned(['refused', 'refused', 'good'])
    await ticks(p, 3)
    assert.deepEqual(results(p), ['refused', 'refused', 'admitted'])
    assert.deepEqual(kinds(p), [], 'no question: the planner was never broken')
    assert.equal(loadState(p.ctx).roleFailures.plan, 0)
    assert.deepEqual(p.events('plan.refused').map((event) => [event.n, event.count, event.dependents]), [[1, 1, 3], [2, 2, 3]])
    assert.equal(loadState(p.ctx).planRefusals, undefined, 'the admitted plan started the count again')
    // The run goes on: the admitted plan's work is done in the next cycle.
    await ticks(p, 1)
    assert.equal(p.task(p.tasks().find((task) => task.title === 'make okroot').id).status, 'accepted', p.logs.join('\n'))

    // Plan 3's prompt: both roots in full, newest first, then what fell with each.
    const third = prompts(p)[2]
    const section = third.slice(third.indexOf('## Tasks of earlier plans that were refused'))
    assert.match(section, /^## Tasks of earlier plans that were refused\n\n- "make p2root": check-passes-on-baseline: the check already passes on the baseline[^\n]*\n- "make p1root": check-passes-on-baseline: [^\n]*\n- "make p2dep1", "make p2dep2", "make p2dep3" fell with "make p2root": they depend on it\n- "make p1dep1", "make p1dep2", "make p1dep3" fell with "make p1root": they depend on it\n/)
  })

  test('NX-11: a planned task held because its check names a file that exists nowhere is in the next plan\'s prompt, as a refusal is', async () => {
    const p = await planned(['held', 'good'])
    await ticks(p, 2)
    const held = p.tasks().find((task) => task.title === 'make hroot')
    assert.deepEqual([held.status, held.statusReason], ['blocked', 'check-missing'])
    assert.equal(prompts(p).length, 2, 'the held task is no planned work: the next plan came')
    assert.match(prompts(p)[1], /## Tasks of earlier plans that were refused or held\n\n- "make hroot": check-missing: held, not run: its check names test\/hroot\.more\.sh, which exists nowhere/)
    assert.deepEqual(refusedTasks(p.ctx, p.tasks()).map((entry) => [entry.title, entry.reason]), [['make hroot', 'check-missing']])
  })

  test('the bound: the third refused plan asks the owner which tasks, how often and why, never about the runner; an answer starts the count again', async () => {
    const p = await planned(['refused'])
    await ticks(p, 4)
    assert.equal(p.counter('p'), 3, 'automatic planning waits for the answer')
    assert.deepEqual(results(p), ['refused', 'refused', 'refused'])
    assert.deepEqual(kinds(p), ['plan-refused'])
    const [question] = p.openEscalations('plan-refused')
    assert.equal(question.question, `The last 3 plans (1, 2, 3) admitted nothing: the planner wrote tasks, and the contract gate refused them. Refused for their own reasons: ${['p1', 'p2', 'p3'].map((prefix, i) => `${p.tasks().find((task) => task.title === `make ${prefix}root`).id} "make ${prefix}root" (plan ${i + 1}, check-passes-on-baseline)`).join(', ')}. By reason: check-passes-on-baseline, 3 times (newest: the check already passes on the baseline: there is nothing to do, or the check cannot fail). 9 more tasks fell with them as dependents. Each plan was shown the reasons of the plans before it. What should the planner be told?`)
    assert.doesNotMatch(`${question.question} ${question.recommendation}`, /runner|wrong with the planner/)
    assert.equal(loadState(p.ctx).roleFailures.plan, 0)

    // The owner answers: the answer is a decision the next plan reads, and the count starts again.
    decide(p.ctx, question.id, 'Write checks that fail until the work is done.')
    await ticks(p, 1)
    assert.equal(p.counter('p'), 4)
    assert.match(prompts(p)[3], /Write checks that fail until the work is done\./)
    assert.deepEqual(p.events('plan.refused').map((event) => event.count), [1, 2, 3, 1])
  })

  test('`ratchet resume` lets planning go on without an answer, the count at 0', async () => {
    const p = await planned(['refused'])
    await ticks(p, 4)
    assert.equal(p.counter('p'), 3)
    assert.equal(p.run(['resume']).code, 0)
    assert.equal(loadState(p.ctx).planRefusals, undefined)
    await ticks(p, 1)
    assert.equal(p.counter('p'), 4)
    assert.equal(p.events('plan.refused').at(-1).count, 1)
  })

  test('refused plans alternating with unreadable and empty plans still reach the bound: only an admitted plan, an answer or resume resets it', async () => {
    const p = await planned(['refused', 'unreadable', 'refused', 'empty', 'refused'])
    await ticks(p, 6)
    assert.deepEqual(results(p), ['refused', 'undetermined', 'refused', 'none-admitted', 'refused'])
    assert.deepEqual(p.events('plan.refused').map((event) => event.count), [1, 2, 3])
    assert.deepEqual(kinds(p), ['plan-refused'], 'the runner cap never fired: each refused plan showed the runner works')
    assert.equal(p.counter('p'), 5)
  })

  test('a planner that really fails still stops as today, and asks about the runner', async () => {
    const p = await planned(['unreadable'])
    await ticks(p, 3)
    assert.deepEqual(results(p), ['undetermined', 'undetermined'])
    assert.deepEqual(kinds(p), ['plan'])
    assert.match(p.openEscalations('plan')[0].question, /What is wrong with the planner runner or its output\?/)
    assert.equal(p.events('plan.refused').length, 0)
  })

  test('the shapes: refused with one ignored is refused; an empty plan is not refused and counts as before', async () => {
    const refusedAndIgnored = await planned(['two'], { plan: { auto: true, autoWhenEmpty: true, approval: 'contract-gate', maxTasks: 1 } })
    await ticks(refusedAndIgnored, 1)
    const [result] = refusedAndIgnored.events('plan.result')
    assert.deepEqual([result.result, result.tasks, result.rejected], ['refused', 1, 1])
    assert.equal(JSON.parse(readFileSync(refusedAndIgnored.state('plans', '1', 'result.json'), 'utf8')).ignored, 1)

    const empty = await planned(['empty'])
    await ticks(empty, 1)
    assert.deepEqual(results(empty), ['none-admitted'])
    assert.equal(loadState(empty.ctx).roleFailures.plan, 1, 'an empty plan counts toward the runner cap, as before')
    assert.equal(empty.events('plan.refused').length, 0)
  })

  test('every reason code reaches the next plan by task and reason; dependents never take a root\'s place; the oldest are cut first, and said', () => {
    const at = (i) => new Date(Date.UTC(2026, 10, 20, 0, 0, i)).toISOString()
    const codes = [...REJECTION_REASONS, 'duplicate-requirement-work']
    const tasks = codes.map((code, i) => ({ id: `T${100 + i}`, title: `task ${code}`, status: 'rejected', origin: 'planner', statusReason: code, updatedAt: at(i), deps: [] }))
    tasks.push({ id: 'T999', title: 'a dependent', status: 'rejected', origin: 'planner', statusReason: 'dependency-rejected', updatedAt: at(99), deps: ['T100'] })
    const ctx = { journal: { read: () => tasks.map((task) => ({ type: 'task.contract', taskId: task.id, result: task.statusReason, detail: `why ${task.statusReason}` })) } }
    const refused = refusedTasks(ctx, tasks)
    assert.equal(refused.length, codes.length, 'every root, and no dependent among them')
    const prompt = plannerPrompt({ goal: 'g', decisions: '', taskTable: '(none)', maxTasks: 4, refused })
    for (const code of codes) assert.ok(prompt.includes(`- "task ${code}": ${code}: why ${code}`), code)
    assert.ok(prompt.includes(`- "a dependent" fell with "task ${codes[0]}": it depends on it`))
    assert.ok(prompt.indexOf(`- "task ${codes[0]}"`) < prompt.indexOf('- "a dependent" fell with'), 'roots first')

    const long = Array.from({ length: 30 }, (_, i) => ({ title: `task ${i}`, reason: 'lint', detail: 'x'.repeat(300), fellWith: [] }))
    const cut = plannerPrompt({ goal: 'g', decisions: '', taskTable: '(none)', maxTasks: 4, refused: long })
    assert.ok(cut.includes('- "task 0": lint: '), 'the newest stays')
    assert.ok(!cut.includes('- "task 29": lint: '), 'the oldest goes first')
    assert.match(cut, /\(and \d+ older refused tasks, not shown\)/)
  })
})
