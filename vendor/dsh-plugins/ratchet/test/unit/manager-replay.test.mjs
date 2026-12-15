import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { after, test } from 'node:test'
import { agent } from '../helpers/kit.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'
import { managerDue, managerPrompt, runManager, applyManagerAction } from '../../src/manager.mjs'
import { validateStructured } from '../../src/structured.mjs'
import { loadState } from '../../src/state.mjs'
import { chargeBudget } from '../../src/budget.mjs'
import { changeState } from '../../src/regression.mjs'
import { runnerSlots } from '../../src/pipeline.mjs'
after(cleanup)
const action = { kind: 'prioritize', taskId: 'fix', priority: 1, observation: 'The required behavior still fails.', reason: 'Fix the required behavior first.' }
const manager = (repo) => agent(repo, 'm', `out('manager', ${JSON.stringify({ summary: 'One required behavior remains.', actions: [action] })})`, { frontier: true })
test('canonical frontier manager executes hourly, persists result and cannot accept a task', async () => {
  const p = await startProject({ agents: { m: manager }, config: { roles: { worker: [], manager: 'm' } } })
  await p.addTask()
  const state = loadState(p.ctx)
  assert.equal(managerDue(p.ctx, state), true)
  const result = await runManager(p.ctx, { state })
  assert.equal(result.state, 'ok', JSON.stringify(result))
  assert.equal(p.task('fix').priority, 1)
  assert.equal(p.task('fix').status, 'ready')
  assert.equal(managerDue(p.ctx, state), false)
  assert.equal(await runManager(p.ctx, { state }), null)
  assert.equal(p.events('manager.result').length, 1)
  state.manager.lastAt = new Date(Date.now() - 61 * 60000).toISOString()
  assert.equal(managerDue(p.ctx, state), true)
})
test('manager receives sealed operator priorities when deciding its next action', async () => {
  const p = await startProject()
  p.ctx.integrity.write(p.ctx.paths.decisions(), 'Prioritize the playable route.')
  assert.match(managerPrompt(p.ctx, loadState(p.ctx)), /Prioritize the playable route/)
  assert.match(managerPrompt(p.ctx, loadState(p.ctx)), /"reviewQueue":/)
})

test('a targetless coach action is declined without dropping the other actions or summary', async () => {
  const plan = { summary: 'Two independent observations', actions: [{ ...action, kind: 'coach', taskId: null }, action] }
  const p = await startProject({ agents: { m: (repo) => agent(repo, 'm', `out('manager', ${JSON.stringify(plan)})`, { frontier: true }) },
    config: { roles: { worker: [], manager: 'm' } } })
  await p.addTask()
  const result = await runManager(p.ctx)
  assert.equal(result.summary, plan.summary)
  assert.deepEqual(result.actions.map((entry) => entry.applied), [false, true])
  assert.match(result.actions[0].reason, /requires an existing task ID/)
  assert.equal(p.task('fix').priority, 1)
})
test('user stop defeats manager actions and hourly continuation', async () => {
  const p = await startProject({ agents: { m: manager }, config: { roles: { worker: [], manager: 'm' } } })
  await p.addTask()
  writeFileSync(p.ctx.paths.pause(), 'user stopped')
  const state = loadState(p.ctx)
  assert.equal(await runManager(p.ctx, { state }), null)
  assert.equal((await applyManagerAction(p.ctx, action, { state })).applied, false)
  assert.equal(p.events('manager.result').length, 0)
})
test('manager cannot change requirements, accept work, execute arbitrary commands or retry without evidence', async () => {
  for (const kind of ['accept', 'edit-requirements', 'shell', 'unhalt', 'publish']) {
    assert.equal(validateStructured('manager', { summary: 'unsafe', actions: [{ ...action, kind }] }).ok, false)
  }
  const p = await startProject()
  await p.addTask()
  const r = await applyManagerAction(p.ctx, { ...action, kind: 'retry', probe: 'rm -rf /', approach: 'try again' }, { state: loadState(p.ctx) })
  assert.equal(r.applied, false)
})
test('a manager failure never prevents independent worker progress', async () => {
  const p = await startProject({
    agents: { w: "write('src/fix.txt','fixed\\n')", m: (repo) => agent(repo, 'm', "out('manager',{nonsense:true})", { frontier: true }) },
    config: { roles: { worker: ['w'], manager: 'm' } },
  })
  await p.addTask()
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.equal(p.task('fix').status, 'accepted')
  assert.equal(p.events('manager.result')[0].state, 'undetermined')
})

test('routine frontier work cannot spend the manager and recovery reserve', async () => {
  const p = await startProject({ agents: { m: manager }, config: { roles: { worker: [], manager: 'm' }, budget: { frontier: { maxCallsPerDay: 2, maxUsdPerDay: 10, reserveCalls: 1, reserveUsd: 1 } } } })
  assert.equal(chargeBudget(p.ctx, { role: 'planner', runner: 'm' }).ok, true)
  assert.equal(chargeBudget(p.ctx, { role: 'planner', runner: 'm' }).ok, false)
  assert.equal(chargeBudget(p.ctx, { role: 'manager', runner: 'm' }).ok, true)
  assert.equal(chargeBudget(p.ctx, { role: 'manager', runner: 'm' }).ok, false, 'the total budget still applies')
})

test('manager capacity changes require fresh measured pressure and stay inside policy', async () => {
  const program = `for (const e of [{type:'context',values:{observedAt:new Date().toISOString(),queueSeconds:90,waiting:2,errors:0,gpuUtil:99}},{type:'assertion',id:'fresh',status:'pass'},{type:'complete',status:'pass'}]) console.log('RATCHET_CHECK '+JSON.stringify({version:1,runId:process.env.RATCHET_CHECK_RUN_ID,...e}))`
  const p = await startProject({ agents: { w: '' }, config: { parallel: { max: 2 }, checks: { pressure: { adapter: 'events', argv: [process.execPath, '-e', program], requiredAssertions: ['fresh'], context: {}, artifacts: [] } } } })
  const state = loadState(p.ctx)
  changeState(p.ctx, state, (s) => { s.manager = {} })
  const action = { kind: 'capacity', runner: 'w', capacity: 1, probe: 'pressure', observation: 'Provider queue is growing.', reason: 'Reduce queue waiting without changing the mission.' }
  const result = await applyManagerAction(p.ctx, action, { state })
  assert.equal(result.applied, true)
  assert.equal(runnerSlots(p.ctx, 'w').capacity, 1)
  assert.equal((await applyManagerAction(p.ctx, { ...action, capacity: 3 }, { state })).applied, false)
  assert.equal((await applyManagerAction(p.ctx, { ...action, probe: 'unregistered' }, { state })).applied, false)
  changeState(p.ctx, state, (s) => { s.manager.capacity.w.at = new Date(Date.now() - 3 * 3600000).toISOString() })
  assert.equal(runnerSlots(p.ctx, 'w').capacity, 2, 'stale adjustments expire in a reused supervisor too')
})
