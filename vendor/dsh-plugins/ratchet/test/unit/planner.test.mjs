import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test as runTest } from 'node:test'
import { exitCodeFor } from '../../src/errors.mjs'
import { openEscalation, openEscalations, resolveEscalation } from '../../src/escalations.mjs'
import { contractRef, integrationRef, loadTasks } from '../../src/ledger.mjs'
import { planDue, runPlan } from '../../src/planner.mjs'
import { applyManagerAction } from '../../src/manager.mjs'
import { loadState } from '../../src/state.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'
import { agentLab, cleanupLabs } from '../helpers/unit-roles.mjs'

after(() => {
  cleanup()
  cleanupLabs()
})

const collected = []
const test = (name, fn) => collected.push([name, fn])

const js = JSON.stringify

/** One plan.json task whose contract file `test/<name>.check.sh` requires `src/<name>.txt`. */
const planned = (name, over = {}) => ({
  title: `add ${name}`,
  goal: `src/${name}.txt exists`,
  acceptance: [`src/${name}.txt exists`],
  check: { cmd: `sh test/${name}.check.sh`, timeoutSec: 30 },
  contractFiles: [`test/${name}.check.sh`],
  protected: [],
  scope: [],
  deps: [],
  priority: 100,
  ...over,
})
const contractFile = (name) => ({ [`test/${name}.check.sh`]: `test -f src/${name}.txt\n` })

/** Fake planner: writes `files` into its working directory, then plan.json with `tasks`. */
const plannerBody = ({ files = {}, tasks, extra = '' }) => `
note('where', { cwd: process.cwd(), out: OUT_DIR, files: fs.readdirSync('.').sort() })
for (const [rel, content] of Object.entries(${js(files)})) write(rel, content)
${extra}
out('plan', ${js({ tasks })})`

async function planProject(body, config = {}) {
  const lab = agentLab()
  const project = await makeProject({
    config: { roles: { planner: 'p' }, runners: { p: lab.define('p', body, { frontier: config.frontier === true }) }, monitor: { pollSeconds: 0.05, killGraceSeconds: 1 }, ...config.config },
  })
  writeFileSync(project.ctx.paths.goal(), '# Goal\n\nGOAL-TOKEN make every value file exist.\n')
  return { project, ctx: project.ctx, lab }
}

/** The planner's retry-cap question, as `noteRoleResult` opens it: the cap stands while it is open (RR-9). */
const askCap = (ctx) => openEscalation(ctx, { kind: 'plan', taskId: null, question: 'The plan failed 2 times in a row.', recommendation: '', context: { roleRetryCap: 'plan', failures: 2 }, notify: false })

const byTitle = (ctx, title) => loadTasks(ctx).find((task) => task.title === title)
const events = (project, type, taskId) => project.journal(type).filter((event) => taskId === undefined || event.taskId === taskId)

// ---------------------------------------------------------------------------------------------
// The run and the contract commits
// ---------------------------------------------------------------------------------------------

test('a planned task may name a look, and the stored task carries it (FLOW.md F6.4)', async () => {
  const { project, ctx } = await planProject(plannerBody({
    files: { ...contractFile('alpha') },
    tasks: [planned('alpha', { look: { cmd: 'sh test/alpha.look.sh', timeoutSec: 45 } }), planned('beta', { contractFiles: [] })],
  }))
  assert.equal((await runPlan(ctx)).result, 'admitted')
  assert.deepEqual(byTitle(ctx, 'add alpha').look, { cmd: 'sh test/alpha.look.sh', timeoutSec: 45 }, 'the task is stored with the probe the planner named')
  assert.equal(byTitle(ctx, 'add beta').look, undefined, 'a task without one keeps the default')
})

test('every planned task gets a contract commit holding exactly its contractFiles from the planner\'s directory; everything else the planner changed is discarded', async () => {
  const plannerEdit = 'planner edit of an existing file\n'
  const { project, ctx, lab } = await planProject(plannerBody({
    files: { ...contractFile('alpha'), ...contractFile('beta'), 'notes/scratch.txt': 'not a contract file\n', 'src/value.txt': plannerEdit },
    tasks: [planned('alpha', { scope: ['src/**'], priority: 40 }), planned('beta')],
  }))
  ctx.integrity.write(ctx.paths.decisions(), '# Decisions\n\n- DECISIONS-TOKEN integers only.\n')
  project.task({ id: 'OLD', title: 'TABLE-TOKEN an earlier task' }, { status: 'proposed' })
  const tip = project.rev(integrationRef(ctx.config))

  const result = await runPlan(ctx)
  assert.deepEqual([result.ran, result.n, result.result, result.admitted, result.rejected, result.ignored], [true, 1, 'admitted', 2, 0, 0])
  assert.equal(lab.count('p'), 1)
  assert.deepEqual(result.tasks.map((t) => [t.index, t.title, t.admitted, t.result, t.status]), [[0, 'add alpha', true, 'admitted', 'proposed'], [1, 'add beta', true, 'admitted', 'proposed']])

  for (const [name, other] of [['alpha', 'beta'], ['beta', 'alpha']]) {
    const task = byTitle(ctx, `add ${name}`)
    assert.equal(task.origin, 'planner')
    assert.equal(task.status, 'proposed', 'plan.approval defaults to "human"')
    assert.deepEqual(task.contract.files, [`test/${name}.check.sh`])
    const { commit } = task.contract
    assert.equal(project.rev(contractRef(task.id)), commit, 'ratchet/contract/<id> is the contract commit')
    assert.equal(project.show(commit, `test/${name}.check.sh`), `test -f src/${name}.txt\n`, 'the contract file is taken from the planner\'s directory')
    assert.deepEqual(project.git('ls-tree', '-r', '--name-only', commit).split('\n'), [`test/${name}.check.sh`], `the contract commit holds exactly the contractFiles, not ${other}'s and nothing else`)
    assert.ok(events(project, 'task.created', task.id).some((e) => e.origin === 'planner'))
    assert.ok(events(project, 'task.contract', task.id).some((e) => e.result === 'admitted'))
  }
  const alpha = byTitle(ctx, 'add alpha')
  assert.deepEqual([alpha.goal, alpha.acceptance, alpha.check, alpha.scope, alpha.priority], ['src/alpha.txt exists', ['src/alpha.txt exists'], { cmd: 'sh test/alpha.check.sh', timeoutSec: 30 }, ['src/**'], 40])

  // Nothing else survives: no branch moved, the user's tree is untouched, the planner's directory is gone.
  assert.equal(project.rev(integrationRef(ctx.config)), tip)
  assert.equal(project.git('status', '--porcelain'), '')
  assert.equal(readFileSync(join(project.repo, 'src', 'value.txt'), 'utf8'), 'old\n')
  assert.equal(existsSync(join(project.repo, 'notes')), false)
  assert.deepEqual(readdirSync(ctx.paths.scratchRoot()), [])
  assert.deepEqual(readdirSync(ctx.paths.ioRoot()), [])

  // The journal and the record.
  const [planResult] = project.journal('plan.result')
  assert.deepEqual([planResult.n, planResult.result, planResult.tasks, planResult.admitted, planResult.rejected], [1, 'admitted', 2, 2, 0])
  assert.deepEqual(readdirSync(join(ctx.stateDir, 'plans', '1')).sort(), ['plan.json', 'planner.err', 'planner.out', 'planner.prompt.md', 'result.json'])
  assert.equal(project.readState('plans', '1', 'result.json').result, 'admitted')
  assert.equal(JSON.parse(readFileSync(join(ctx.stateDir, 'plans', '1', 'plan.json'), 'utf8')).tasks.length, 2)
  assert.equal(project.state().roleFailures.plan, 0)

  // The planner ran as its own role, in a scratch repository of integration, with the documented prompt.
  const [given] = lab.given('p')
  assert.equal(given.role, 'planner')
  assert.equal(given.env.RATCHET_ROLE, 'planner')
  for (const fact of ['GOAL-TOKEN', 'DECISIONS-TOKEN', 'TABLE-TOKEN an earlier task', 'at most 5', 'plan.json']) assert.ok(given.prompt.includes(fact), `the prompt lacks ${fact}`)
  const [where] = lab.notes('p', 'where')
  assert.ok(where.cwd.startsWith(ctx.paths.scratchRoot()) && where.out.startsWith(ctx.paths.ioRoot()))
  assert.deepEqual(where.files, ['.git', 'src', 'test'])
  const stateDir = ctx.stateDir.replace(/^\/private/, '')
  assert.ok(!given.prompt.includes(stateDir), 'no state-directory path in the planner prompt')
  for (const [name, value] of Object.entries(given.env)) assert.ok(!String(value).includes(stateDir), `${name} names the state directory`)
  assert.equal(ctx.integrity.verify().ok, true)
})

test('the planner\'s check.timeoutSec is stored bounded by plan.timeoutSec, and the plan result says so', async () => {
  const { ctx } = await planProject(plannerBody({
    files: { ...contractFile('huge'), ...contractFile('unset'), ...contractFile('small') },
    tasks: [
      planned('huge', { check: { cmd: 'sh test/huge.check.sh', timeoutSec: 1e9 } }),
      planned('unset', { check: { cmd: 'sh test/unset.check.sh' } }),
      planned('small', { check: { cmd: 'sh test/small.check.sh', timeoutSec: 5 } }),
    ],
  }), { config: { plan: { timeoutSec: 20 } } })
  const result = await runPlan(ctx)
  assert.equal(result.admitted, 3)
  assert.deepEqual(['huge', 'unset', 'small'].map((name) => byTitle(ctx, `add ${name}`).check.timeoutSec), [20, 20, 5],
    'the planner\'s value, or the default of 300 s, never above plan.timeoutSec')
  assert.match(result.tasks[0].detail, /check\.timeoutSec 1000000000 was lowered to plan\.timeoutSec \(20\)/)
  assert.match(result.tasks[1].detail, /check\.timeoutSec 300 was lowered/)
  assert.equal(result.tasks[2].detail, '')
})

test('under contract-gate approval, planned tasks an interruption left proposed make a plan due; runPlan finishes their admission and runs no planner', async () => {
  const { project, ctx, lab } = await planProject(plannerBody({ files: contractFile('fresh'), tasks: [planned('fresh')] }), { config: { plan: { approval: 'contract-gate', auto: false } } })
  const contract = (name, body) => ctx.git.buildCommit({ base: null, parents: [], files: { [`test/${name}.check.sh`]: body }, message: name })
  const one = await contract('one', 'test -f src/one.txt\n')
  const two = await contract('two', 'test -f src/two.txt\n')
  const stored = (id, commit, extra = {}) => project.task({
    id, title: `orphan ${id}`, origin: 'planner', check: { cmd: `sh test/${id.toLowerCase()}.check.sh`, timeoutSec: 30 }, contract: { commit, files: [`test/${id.toLowerCase()}.check.sh`] }, ...extra,
  }, { status: 'proposed' })
  // As submitTasks leaves them when its gate is cut short: stored, proposed, never gated.
  stored('TWO', two.commit, { deps: ['ONE'] })
  stored('ONE', one.commit)
  project.task({ id: 'MINE', title: 'a human task' }, { status: 'proposed' })

  const state = loadState(ctx)
  const tasks = loadTasks(ctx)
  assert.equal(planDue(ctx, { state, tasks }), true, 'due although plan.auto is false and proposed tasks exist')
  const cap = await askCap(ctx)
  assert.equal(planDue(ctx, { state: { ...state, roleFailures: { audit: 0, plan: 2 } }, tasks }), false, 'not while the planner is capped')
  resolveEscalation(ctx, cap.id, { answer: 'looked', by: 'test' })
  assert.equal(planDue(ctx, { state: { ...state, holds: [{ kind: 'review-queue', reason: 'x', since: 'now' }] }, tasks }), false, 'not while a hold is active')

  const result = await runPlan(ctx, { state })
  assert.equal(lab.count('p'), 0, 'no planner ran')
  assert.deepEqual([result.ran, result.n, result.result, result.admitted, result.rejected], [false, null, 'admitted', 2, 0])
  assert.deepEqual(result.tasks.map((entry) => [entry.taskId, entry.status]).sort(), [['ONE', 'ready'], ['TWO', 'ready']])
  const gatedOrder = project.journal('task.contract').map((event) => event.taskId)
  assert.deepEqual(gatedOrder, ['ONE', 'TWO'], 'a task is gated after the task it depends on')
  assert.deepEqual(['ONE', 'TWO', 'MINE'].map((id) => loadTasks(ctx).find((task) => task.id === id).status), ['ready', 'ready', 'proposed'], 'a human\'s proposed task is not touched')
  const [event] = project.journal('plan.result')
  assert.deepEqual([event.n, event.result, event.admitted, event.resumed], [null, 'admitted', 2, true])
  assert.equal(project.state().roleFailures.plan, 0)
  assert.equal(planDue(ctx, { state: loadState(ctx), tasks: loadTasks(ctx) }), false, 'nothing is left to finish')

  // The next call is an ordinary plan again.
  const next = await runPlan(ctx)
  assert.deepEqual([next.ran, next.n, next.result], [true, 1, 'admitted'])
  assert.equal(lab.count('p'), 1)
})

test('finishing an interrupted admission that is interrupted again leaves the tasks proposed; under human approval nothing is finished', async () => {
  const { project, ctx, lab } = await planProject(plannerBody({ tasks: [] }), { config: { plan: { approval: 'contract-gate' } } })
  const slow = await ctx.git.buildCommit({ base: null, parents: [], files: { 'test/slow.check.sh': 'sleep 20\nexit 1\n' }, message: 'slow' })
  project.task({ id: 'SLOW', origin: 'planner', check: { cmd: 'sh test/slow.check.sh', timeoutSec: 60 }, contract: { commit: slow.commit, files: ['test/slow.check.sh'] } }, { status: 'proposed' })
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 300)
  const result = await runPlan(ctx, { signal: controller.signal })
  assert.deepEqual([result.result, result.aborted, result.ran], ['aborted', true, false])
  assert.equal(loadTasks(ctx)[0].status, 'proposed')
  assert.equal(project.state().roleFailures.plan, 0, 'an interruption is not counted')
  assert.equal(lab.count('p'), 0)

  const human = await planProject(plannerBody({ tasks: [] }), { config: { plan: { approval: 'human', auto: true } } })
  human.project.task({ id: 'WAIT', origin: 'planner', contract: { commit: slow.commit, files: ['test/slow.check.sh'] } }, { status: 'proposed' })
  assert.equal(planDue(human.ctx, { state: loadState(human.ctx), tasks: loadTasks(human.ctx) }), false, 'a proposed task waits for task approve')
})

test('plan.approval "contract-gate" makes an admitted task ready at once', async () => {
  const { ctx } = await planProject(plannerBody({ files: contractFile('feature'), tasks: [planned('feature')] }), { config: { plan: { approval: 'contract-gate' } } })
  const result = await runPlan(ctx)
  assert.equal(result.result, 'admitted')
  const task = byTitle(ctx, 'add feature')
  assert.deepEqual([task.origin, task.status], ['planner', 'ready'])
  assert.equal(result.tasks[0].status, 'ready')
})

test('tasks that fail the contract gate are stored as rejected with the reason; a plan whose tasks were all refused counts as a refused plan, not a runner failure (FLOW.md F16)', async () => {
  const { project, ctx } = await planProject(plannerBody({
    files: { 'test/always.check.sh': 'exit 0\n', 'test/check.sh': 'test -f src/delta.txt\n' },
    tasks: [
      planned('always', { title: 'nothing to do' }),
      planned('gamma', { title: 'no contract', contractFiles: [], check: { cmd: 'test -f src/gamma.txt', timeoutSec: 30 } }),
      planned('delta', { title: 'rewrite a test', contractFiles: ['test/check.sh'], check: { cmd: 'sh test/check.sh', timeoutSec: 30 } }),
    ],
  }))
  const result = await runPlan(ctx)
  assert.deepEqual([result.result, result.admitted, result.rejected], ['refused', 0, 3])
  for (const [title, reason] of [['nothing to do', 'check-passes-on-baseline'], ['no contract', 'contract-missing'], ['rewrite a test', 'contract-modifies-existing']]) {
    const task = byTitle(ctx, title)
    assert.deepEqual([task.origin, task.status, task.statusReason], ['planner', 'rejected', reason])
    assert.ok(events(project, 'task.contract', task.id).some((e) => e.result === reason))
  }
  assert.equal(project.show(integrationRef(ctx.config), 'test/check.sh'), project.show('main', 'test/check.sh'), 'the existing test is untouched')
  assert.equal(project.journal('plan.result')[0].result, 'refused')
  // FLOW.md F16.1: the planner wrote a plan; its tasks did not pass. Counted apart from the runner's failures.
  assert.equal(project.state().roleFailures.plan, 0)
  assert.equal(project.state().planRefusals.count, 1)
})

test('an item whose contractFiles path fails the rule for agent-supplied paths admits nothing: "..", an absolute path, a path through a symbolic link', async () => {
  const { project, ctx } = await planProject(plannerBody({
    files: { 'test/dotdot.check.sh': 'test -f src/dotdot.txt\n', 'test/real.check.sh': 'test -f src/linked.txt\n' },
    extra: "fs.symlinkSync('real.check.sh', 'test/link.check.sh')\nfs.symlinkSync('.', 'test/loop')",
    tasks: [
      planned('dotdot', { contractFiles: ['test/../test/dotdot.check.sh'], check: { cmd: 'test -f src/dotdot.txt', timeoutSec: 30 } }),
      planned('escape', { contractFiles: ['../escape.check.sh'], check: { cmd: 'test -f src/escape.txt', timeoutSec: 30 } }),
      planned('absolute', { contractFiles: ['/etc/hosts'], check: { cmd: 'test -f src/absolute.txt', timeoutSec: 30 } }),
      planned('linked', { contractFiles: ['test/link.check.sh'], check: { cmd: 'test -f src/linked.txt', timeoutSec: 30 } }),
      planned('through', { contractFiles: ['test/loop/real.check.sh'], check: { cmd: 'test -f src/linked.txt', timeoutSec: 30 } }),
    ],
  }))
  const result = await runPlan(ctx)
  assert.deepEqual([result.result, result.admitted], ['refused', 0])
  const stored = loadTasks(ctx)
  assert.equal(stored.length, 5)
  assert.deepEqual(stored.filter((task) => task.status !== 'rejected').map((task) => `${task.id}:${task.status}`), [], 'no task may be admitted from an item whose path fails validation')
  assert.deepEqual(result.tasks.map((t) => t.result), ['invalid', 'invalid', 'invalid', 'contract-file-missing', 'contract-file-missing'])
  for (const entry of result.tasks) assert.notEqual(entry.detail, '', `the reason is reported for ${entry.title}`)
  assert.deepEqual((await ctx.git.listRefs('refs/heads/ratchet/contract/')), [], 'no contract branch for a refused task')
  assert.equal(project.git('status', '--porcelain'), '')
})

test('"#n" dependencies resolve to the ids of the same plan, and a task whose "#n" dependency was rejected is rejected as dependency-rejected', async () => {
  const { project, ctx } = await planProject(plannerBody({
    files: { ...contractFile('base'), ...contractFile('follow'), 'test/noop.check.sh': 'exit 0\n', ...contractFile('orphan'), ...contractFile('lost'), ...contractFile('self') },
    tasks: [
      planned('base'),
      planned('follow', { deps: ['#0', 'H1'] }),
      planned('noop'),
      planned('orphan', { deps: ['#2'] }),
      planned('lost', { deps: ['#9'] }),
      planned('self', { deps: ['#5'] }),
    ],
  }), { config: { plan: { maxTasks: 6 } } })
  project.task({ id: 'H1' })

  const result = await runPlan(ctx)
  assert.deepEqual([result.result, result.admitted, result.rejected], ['admitted', 2, 4])
  const [base, follow, noop, orphan, lost, self] = ['base', 'follow', 'noop', 'orphan', 'lost', 'self'].map((name) => byTitle(ctx, `add ${name}`))
  assert.equal(base.status, 'proposed')
  assert.equal(follow.status, 'proposed')
  assert.deepEqual([...follow.deps].sort(), [base.id, 'H1'].sort(), '"#0" resolves to the first task of the plan; an existing id is kept')
  assert.ok(!loadTasks(ctx).some((task) => task.deps.some((dep) => dep.startsWith('#'))), 'no unresolved "#n" reference is stored')
  assert.deepEqual([noop.status, noop.statusReason], ['rejected', 'check-passes-on-baseline'])
  assert.deepEqual([orphan.status, orphan.statusReason], ['rejected', 'dependency-rejected'])
  assert.deepEqual(orphan.deps, [noop.id])
  assert.deepEqual([lost.status, lost.statusReason], ['rejected', 'invalid'], 'a "#n" that names no task of the plan fails the item')
  assert.deepEqual([self.status, self.statusReason], ['rejected', 'invalid'], 'a task cannot depend on itself')
})

test('only the first plan.maxTasks tasks of a plan are used', async () => {
  const names = ['one', 'two', 'three']
  const { ctx } = await planProject(plannerBody({
    files: Object.assign({}, ...names.map(contractFile)),
    tasks: [planned('one'), planned('two', { deps: ['#2'] }), planned('three')],
  }), { config: { plan: { maxTasks: 2 } } })
  const result = await runPlan(ctx)
  assert.deepEqual([result.tasks.length, result.ignored, result.admitted], [2, 1, 1])
  assert.deepEqual(loadTasks(ctx).map((task) => task.title).sort(), ['add one', 'add two'])
  assert.equal(byTitle(ctx, 'add two').statusReason, 'invalid', 'a "#n" pointing at an ignored task names no task of the plan')
  assert.ok(ctx.journal.read().some((event) => event.type === 'plan.result' && event.tasks === 2))
})

// ---------------------------------------------------------------------------------------------
// Undetermined plans and the role retry cap
// ---------------------------------------------------------------------------------------------

test('a planner that writes no parseable plan, or does not end normally, is undetermined: nothing is created, and each failure is counted', async () => {
  const body = `
if (CALL === 1) say('I thought about it and wrote nothing.')
if (CALL === 2) out('plan', 'tasks: not json')
if (CALL === 3) out('plan', ${js({ tasks: [{ title: 'no check', goal: 'g', acceptance: ['a'] }] })})
if (CALL === 4) { for (const [rel, content] of Object.entries(${js(contractFile('late'))})) write(rel, content); out('plan', ${js({ tasks: [planned('late')] })}); fail('error', 'crashed after writing the plan') }
if (CALL === 5) { for (const [rel, content] of Object.entries(${js(contractFile('good'))})) write(rel, content); out('plan', ${js({ tasks: [planned('good')] })}) }`
  const { project, ctx } = await planProject(body, { config: { limits: { roleRetries: 4 }, plan: { auto: true, autoWhenEmpty: true /* section 7.7: these start from an empty ledger */ } } })
  const state = loadState(ctx)
  assert.equal(planDue(ctx, { state, tasks: [] }), true)

  const reasons = []
  for (let call = 1; call <= 4; call += 1) {
    const result = await runPlan(ctx, { state })
    assert.deepEqual([result.ran, result.result, result.admitted, result.n], [true, 'undetermined', 0, call])
    assert.equal(state.roleFailures.plan, call)
    reasons.push(project.readState('plans', String(call), 'result.json').reason)
    assert.equal(result.escalation === null, call < 4)
  }
  assert.deepEqual(reasons, ['missing', 'unparseable', 'invalid', 'runner'])
  assert.deepEqual(loadTasks(ctx), [], 'an undetermined plan creates no task, even when plan.json was written before the crash')
  assert.deepEqual(project.journal('plan.result').map((e) => [e.n, e.result]), [[1, 'undetermined'], [2, 'undetermined'], [3, 'undetermined'], [4, 'undetermined']])

  // At limits.roleRetries the supervisor stops retrying and opens one plan escalation.
  const open = openEscalations(ctx)
  assert.deepEqual(open.map((e) => e.kind), ['plan'])
  assert.equal(planDue(ctx, { state, tasks: [] }), false)

  // A plan on demand still runs; one that admits a task ends the row.
  const good = await runPlan(ctx, { state })
  assert.deepEqual([good.result, good.admitted, good.n], ['admitted', 1, 5])
  assert.equal(project.state().roleFailures.plan, 0)
  assert.deepEqual(openEscalations(ctx), [], 'successful admission closes the old cap escalation')
  assert.deepEqual(readdirSync(ctx.paths.scratchRoot()), [])
})

test('a plan the frontier budget does not allow does not start and is not counted; without a planner runPlan refuses', async () => {
  const { project, ctx, lab } = await planProject(plannerBody({ tasks: [] }), { frontier: true, config: { budget: { frontier: { maxCallsPerDay: 0 } } } })
  const result = await runPlan(ctx)
  assert.deepEqual([result.ran, result.result, result.n], [false, 'blocked', null])
  assert.equal(lab.count('p'), 0)
  assert.deepEqual(project.journal('plan.result'), [])
  assert.deepEqual(project.journal('budget.block').map((e) => [e.role, e.runner]), [['planner', 'p']])
  assert.equal(project.state().roleFailures.plan, 0)
  assert.ok(!existsSync(join(ctx.stateDir, 'plans')))

  const none = await makeProject()
  await assert.rejects(runPlan(none.ctx), (error) => error.code === 'E_PRECONDITION_NO_PLANNER' && exitCodeFor(error) === 3)
})

test('Queue refill defers duplicate plans across manager actions and ticks until work changes', async () => {
  const { project, ctx, lab } = await planProject(plannerBody({ tasks: [] }), { config: { plan: { auto: true, readyTarget: 3 } } })
  project.task({ id: 'startup' }, { status: 'ready' })
  const action = { kind: 'replan', observation: 'One route task queued', reason: 'Check for independent work' }
  const state = loadState(ctx)
  const first = await applyManagerAction(ctx, action, { state })
  assert.deepEqual([first.applied, first.result, first.plan], [false, 'waiting', 1])
  assert.equal(planDue(ctx, { state: loadState(ctx), tasks: loadTasks(ctx) }), false)
  assert.equal((await applyManagerAction(ctx, action, { state })).applied, false)
  assert.equal(lab.count('p'), 1)
  assert.equal(loadState(ctx).roleFailures.plan, 0)
  project.task({ id: 'replay' }, { status: 'ready' })
  assert.equal(planDue(ctx, { state, tasks: loadTasks(ctx) }), true)
  assert.equal((await runPlan(ctx, { state, refill: true })).result, 'waiting')
  assert.equal(lab.count('p'), 2)
})

test('refill uses remaining slots and the manager cannot bypass a planner cap', async () => {
  const files = { ...contractFile('alpha'), ...contractFile('beta') }
  const { project, ctx, lab } = await planProject(plannerBody({ files, tasks: [planned('alpha'), planned('beta')] }), {
    config: { plan: { maxPending: 2, readyTarget: 3, approval: 'contract-gate' } },
  })
  project.task({ id: 'existing' }, { status: 'ready' })
  const result = await runPlan(ctx, { refill: true })
  assert.deepEqual([result.admitted, result.ignored], [1, 1])
  assert.equal((await runPlan(ctx, { refill: true })).detail, 'pending queue is full')
  const state = loadState(ctx)
  state.roleFailures.plan = ctx.config.limits.roleRetries
  await askCap(ctx)
  const action = { kind: 'replan', reason: 'need work', observation: 'a free slot' }
  assert.equal((await applyManagerAction(ctx, action, { state })).reason, 'planner retry cap reached')
  assert.equal(lab.count('p'), 1)
})

test('an empty plan is read, admits nothing and counts as a failed plan', async () => {
  const { project, ctx } = await planProject(plannerBody({ tasks: [] }))
  const result = await runPlan(ctx)
  assert.deepEqual([result.result, result.tasks, result.admitted], ['none-admitted', [], 0])
  assert.equal(project.state().roleFailures.plan, 1)
})

// ---------------------------------------------------------------------------------------------
// When a plan is due
// ---------------------------------------------------------------------------------------------

test('planDue: with plan.auto, only when no task is ready, running, gated or proposed, no hold is active, the goal is not met and the planner is not capped', async () => {
  const lab = agentLab()
  const make = (config) => makeProject({ config: { roles: { planner: 'p' }, runners: { p: lab.define('p', '') }, ...config } })
  const auto = await make({ plan: { auto: true, autoWhenEmpty: true /* section 7.7: these start from an empty ledger */ }, limits: { roleRetries: 2 } })
  const { ctx } = auto
  const state = auto.state()
  const due = (tasks, over = {}, requested = false) => planDue(ctx, { state: { ...state, ...over }, tasks, requested })

  assert.equal(due([]), true, 'an empty ledger makes a plan due')
  for (const status of ['accepted', 'merged', 'rejected', 'superseded', 'satisfied', 'blocked', 'failed']) assert.equal(due([{ status }]), true, status)
  for (const status of ['ready', 'running', 'gated', 'proposed']) assert.equal(due([{ status: 'accepted' }, { status }]), false, status)
  assert.equal(due([], { holds: [{ kind: 'review-queue', reason: 'x', since: 'now' }] }), false, 'a hold is active')
  assert.equal(due([], { goalMet: { at: 'now', commit: auto.head } }), false, 'the goal is met')
  // RR-9: at the count the cap stands while its question is open; an answered question gives one more try.
  assert.equal(due([], { roleFailures: { audit: 0, plan: 2 } }), true, 'at the count, with no question open')
  const cap = await askCap(ctx)
  assert.equal(due([], { roleFailures: { audit: 0, plan: 2 } }), false, 'the planner is capped')
  resolveEscalation(ctx, cap.id, { answer: 'looked', by: 'test' })
  assert.equal(due([], { roleFailures: { audit: 0, plan: 2 } }), true, 'the question answered: one more try')
  assert.equal(due([], { roleFailures: { audit: 5, plan: 1 } }), true)

  // An audit's replan verdict, or `ratchet plan`, makes a plan due whatever else holds.
  assert.equal(due([{ status: 'ready' }], { roleFailures: { audit: 0, plan: 9 }, holds: [{ kind: 'audit', reason: 'x', since: 'now' }] }, true), true)

  const manual = await make({ plan: { auto: false } })
  assert.equal(planDue(manual.ctx, { state: manual.state(), tasks: [] }), false, 'plan.auto false: never on its own')
  assert.equal(planDue(manual.ctx, { state: manual.state(), tasks: [], requested: true }), true)
  const none = await makeProject({ config: { plan: { auto: true, autoWhenEmpty: true /* section 7.7: these start from an empty ledger */ } } })
  assert.equal(planDue(none.ctx, { state: none.state(), tasks: [], requested: true }), false, 'no planner configured')

  // plan.autoWhenEmpty false (the default): an empty ledger waits for the human's first task.
  const waits = await make({ plan: { auto: true } })
  const wDue = (tasks, requested = false) => planDue(waits.ctx, { state: waits.state(), tasks, requested })
  assert.equal(wDue([]), false, 'an empty ledger does not start the planner by itself')
  assert.equal(wDue([], true), true, 'ratchet plan or a replan verdict still runs it')
  assert.equal(wDue([{ status: 'accepted' }]), true, 'once any task exists, plan.auto applies as before')
  assert.equal(wDue([{ status: 'rejected' }]), true)
})

test('planDue (NX-7): a task the supervisor made for itself is maintenance, not planned work: it neither stops automatic planning nor fills plan.readyTarget', async () => {
  const lab = agentLab()
  const make = (plan) => makeProject({ config: { roles: { planner: 'p' }, runners: { p: lab.define('p', '') }, plan: { auto: true, ...plan } } })
  const queued = (id, over = {}) => ({ id, status: 'ready', origin: 'planner', deps: [], priority: 100, createdAt: '2026-11-24T00:00:00.000Z', ...over })
  const done = { id: 'A', status: 'accepted', origin: 'planner', deps: [] }
  // A budget task (a builder of origin steward) and a person's refactoring (profile refactorer).
  const maintenance = [queued('S1', { origin: 'steward', finding: { kind: 'budget', key: 'budget:map:frame', paths: [] } }), queued('S2', { origin: 'human', profile: 'refactorer' })]

  const empty = await make({})
  const due = (project, tasks) => planDue(project.ctx, { state: project.state(), tasks })
  assert.equal(due(empty, [done, ...maintenance]), true, 'queued maintenance does not stop automatic planning (plan.readyTarget 0)')
  assert.equal(due(empty, [done, ...maintenance, queued('B1')]), false, 'planned work still does')

  const target = await make({ readyTarget: 2 })
  assert.equal(due(target, [done, ...maintenance, queued('B1')]), true, 'two ready maintenance tasks leave plan.readyTarget 2 unfilled')
  assert.equal(due(target, [done, queued('B1'), queued('B2')]), false, 'two ready planned tasks fill it')
})

describe('planner', { concurrency: 6 }, () => {
  for (const [name, fn] of collected) runTest(name, fn)
})
