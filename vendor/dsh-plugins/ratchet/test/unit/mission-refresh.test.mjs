import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { checkMission, missionRefreshPlan } from '../../src/mission.mjs'
import { compareDependencies, sourceDependencies } from '../../src/source-dependencies.mjs'
import { loadState } from '../../src/state.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const checker = `const emit=e=>console.log('RATCHET_CHECK '+JSON.stringify({version:1,runId:process.env.RATCHET_CHECK_RUN_ID,...e})); emit({type:'assertion',id:'value',status:'pass'}); emit({type:'complete',status:'pass'});`
const requirement = { source: 'Keep the behavior.', disposition: 'required', acceptance: ['keep it'], checks: ['check'], terms: [] }
const policy = { adapter: 'events', argv: [process.execPath, 'test/check.mjs'], requiredAssertions: ['value'], artifacts: [], context: {}, sourceDependencies: ['src/**'] }

test('declared source snapshots distinguish modifications, deletions, additions and missing declarations', () => {
  const one = [{ path: 'src/a', mode: '100644', type: 'blob', sha: 'a' }]
  const before = sourceDependencies(['src/**'], one)
  assert.equal(before.state, 'recorded')
  assert.deepEqual(compareDependencies(before, sourceDependencies(['src/**'], one)), { state: 'unchanged', changed: [] })
  for (const [tree, changed] of [
    [[{ ...one[0], sha: 'b' }], ['src/a']],
    [[...one, { path: 'src/b', mode: '100644', type: 'blob', sha: 'c' }], ['src/b']],
    [[{ path: 'src/b', mode: '100644', type: 'blob', sha: 'c' }], ['src/a', 'src/b']],
  ]) assert.deepEqual(compareDependencies(before, sourceDependencies(['src/**'], tree)), { state: 'changed', changed })
  assert.equal(sourceDependencies([], one).state, 'undeclared')
  assert.equal(sourceDependencies(['missing/**'], one).state, 'incomplete')
  assert.equal(sourceDependencies(['src/**'], null).state, 'unknown')
  assert.deepEqual(compareDependencies({ state: 'recorded', files: [null] }, before), { state: 'unknown' })
  assert.deepEqual(compareDependencies(before, sourceDependencies(['src/**'], [])), { state: 'changed', changed: ['src/a'] })
})

test('mission refresh describes declared source changes while requiring evidence on the exact commit', async () => {
  const p = await startProject({ goal: 'Keep the behavior.',
    files: { 'src/a.txt': 'one', 'other.txt': 'one', 'test/check.mjs': checker },
    config: { checks: { check: policy }, mission: { enforce: true, requirements: { value: requirement } } } })
  const state = loadState(p.ctx)
  const first = await checkMission(p.ctx, { cwd: p.dir, commit: p.head, state })
  assert.equal(first.passed, true)
  assert.equal(first.refresh.action, 'recheck-whole-commit')
  assert.equal(first.requirements.value.checks[0].dependencies.state, 'recorded')
  const same = await missionRefreshPlan(p.ctx, state)
  assert.equal(same.stale, false)
  assert.equal(same.runtime, 'not-tracked')
  p.write('other.txt', 'two')
  const unrelated = p.commit('unrelated')
  let plan = await missionRefreshPlan(p.ctx, { ...state, integration: unrelated })
  assert.equal(plan.stale, true)
  assert.equal(plan.action, 'recheck-whole-commit')
  assert.equal(plan.checks[0].reason, 'unchanged')
  assert.equal(plan.runtime, 'not-tracked')
  p.write('src/a.txt', 'two')
  const changed = p.commit('source change')
  plan = await missionRefreshPlan(p.ctx, { ...state, integration: changed })
  assert.equal(plan.checks[0].reason, 'changed')
  assert.deepEqual(plan.checks[0].changed, ['src/a.txt'])
  p.git('rm', 'src/a.txt')
  const removed = p.commit('remove source')
  plan = await missionRefreshPlan(p.ctx, { ...state, integration: removed })
  assert.equal(plan.checks[0].reason, 'changed')
  assert.deepEqual(plan.checks[0].changed, ['src/a.txt'])
  assert.deepEqual(plan.checks[0].unmatched, ['src/**'])
  const incomplete = await checkMission(p.ctx, { cwd: p.dir, commit: removed, state })
  assert.equal(incomplete.passed, false)
  assert.equal(incomplete.requirements.value.checks[0].state, 'undetermined')
  const changedContext = { ...p.ctx, config: { ...p.ctx.config, checks: {
    ...p.ctx.config.checks, check: { ...p.ctx.config.checks.check, context: { renderer: 'other' } },
  } } }
  plan = await missionRefreshPlan(changedContext, { ...state, integration: unrelated })
  assert.equal(plan.checks[0].reason, 'policy-changed')
})

test('an unconfigured project does not claim source or environment coverage', async () => {
  const p = await startProject()
  assert.deepEqual(await missionRefreshPlan(p.ctx, loadState(p.ctx)), { enabled: false, checks: [] })
})

test('refresh and receipts share one source tree but each requirement executes its own check', async () => {
  const p = await startProject({ goal: 'Keep the behavior.',
    files: { 'src/a.txt': 'one', 'test/check.mjs': checker },
    config: { checks: { check: policy }, mission: { enforce: true, requirements: { a: requirement, b: requirement } } } })
  const state = loadState(p.ctx)
  const reads = []
  let available = true
  const ctx = { ...p.ctx, git: { ...p.ctx.git, async listTree(rev) {
    reads.push(rev)
    if (!available) throw new Error('unavailable')
    return p.ctx.git.listTree(rev)
  } } }
  const run = () => checkMission(ctx, { cwd: p.dir, commit: p.head, state })
  const first = await run()
  assert.equal(first.passed, true)
  assert.deepEqual(reads, [p.head])
  assert.deepEqual(first.refresh.checks.map((check) => check.source), ['recorded', 'recorded'])
  const [a, b] = [first.requirements.a.checks[0], first.requirements.b.checks[0]]
  assert.deepEqual(a.dependencies, b.dependencies)
  assert.ok(a.evidence.runId && b.evidence.runId)
  assert.notEqual(a.evidence.runId, b.evidence.runId)

  // Current evidence needs no source scan for a status query. A new execution
  // always takes a new snapshot and cannot use a previous successful lookup.
  assert.equal((await missionRefreshPlan(ctx, state)).stale, false)
  assert.deepEqual(reads, [p.head])
  available = false
  const second = await run()
  assert.deepEqual(reads, [p.head, p.head])
  assert.equal(second.passed, false)
  for (const result of Object.values(second.requirements)) {
    assert.equal(result.checks[0].state, 'undetermined')
    assert.equal(result.checks[0].dependencies.state, 'unknown')
  }
})

test('a changed integration commit schedules a fresh mission check and records affected dependencies', async () => {
  const realChecker = `import fs from 'node:fs'; const ok=fs.readFileSync('src/a.txt','utf8')==='fixed'; const emit=e=>console.log('RATCHET_CHECK '+JSON.stringify({version:1,runId:process.env.RATCHET_CHECK_RUN_ID,...e})); emit({type:'assertion',id:'value',status:ok?'pass':'fail'});emit({type:'complete',status:ok?'pass':'fail'});process.exitCode=ok?0:1;`
  const p = await startProject({ goal: 'Keep the behavior.',
    files: { 'src/a.txt': 'broken', 'test/check.mjs': realChecker },
    agents: { w: "write('src/a.txt','fixed')" },
    config: { checks: { check: policy }, mission: { enforce: true, requirements: { value: requirement } } } })
  await p.addTask({ requirements: ['value'], acceptance: ['keep it'], check: { cmd: 'grep -qx fixed src/a.txt', timeoutSec: 5 } })
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  const state = loadState(p.ctx)
  assert.equal(state.missionEvidence.commit, state.integration)
  assert.equal(state.missionEvidence.passed, true)
  assert.equal(state.missionEvidence.refresh.action, 'recheck-whole-commit')
  assert.equal(state.missionEvidence.refresh.checks[0].reason, 'changed')
  assert.deepEqual(state.missionEvidence.refresh.checks[0].changed, ['src/a.txt'])
})


test('an enabled mission without declared dependencies schedules full refresh with unknown source coverage', async () => {
  const { sourceDependencies: omitted, ...undeclaredPolicy } = policy
  const p = await startProject({ goal: 'Keep the behavior.',
    files: { 'src/a.txt': 'one', 'test/check.mjs': checker },
    config: { checks: { check: undeclaredPolicy, unrelated: policy }, mission: { enforce: true, requirements: { value: requirement } } } })
  const state = loadState(p.ctx)
  let reads = 0
  const ctx = { ...p.ctx, git: { ...p.ctx.git, listTree(rev) { reads++; return p.ctx.git.listTree(rev) } } }
  await checkMission(ctx, { cwd: p.dir, commit: p.head, state })
  p.write('src/a.txt', 'two')
  const commit = p.commit('change source')
  const plan = await missionRefreshPlan(ctx, { ...state, integration: commit })
  assert.equal(reads, 0, 'declarations in unrelated checks need no source lookup')
  assert.equal(plan.stale, true)
  assert.equal(plan.action, 'recheck-whole-commit')
  assert.equal(plan.checks[0].reason, 'undeclared')
  assert.equal(plan.checks[0].source, 'undeclared')
  assert.equal(plan.runtime, 'not-tracked')
})
