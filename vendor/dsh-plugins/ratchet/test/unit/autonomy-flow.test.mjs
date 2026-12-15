import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'
import { changeState } from '../../src/regression.mjs'
import { loadState } from '../../src/state.mjs'
import { applyManagerAction } from '../../src/manager.mjs'
import { markCheckBroken, runTestFix } from '../../src/testfix.mjs'
after(cleanup)
const checker = `import fs from 'node:fs'; const ok=fs.readFileSync('src/fix.txt','utf8').trim()==='fixed'; const emit=e=>console.log('RATCHET_CHECK '+JSON.stringify({version:1,runId:process.env.RATCHET_CHECK_RUN_ID,...e})); emit({type:'assertion',id:'value',status:ok?'pass':'fail'});emit({type:'complete',status:ok?'pass':'fail'});process.exitCode=ok?0:1;`
const policy = { adapter: 'events', argv: [process.execPath, 'test/check.mjs'], requiredAssertions: ['value'], artifacts: [], context: {} }
test('mission completion requires current structured product evidence, and honors the requested duration', async () => {
  const p = await startProject({ goal: 'The value must be fixed.', files: { 'src/fix.txt': 'broken', 'test/check.mjs': checker },
    agents: { w: "write('src/fix.txt','fixed')" }, config: {
      checks: { 'node test/check.mjs': policy },
      mission: { enforce: true, minimumHours: 1, requirements: { value: { source: 'The value must be fixed.', disposition: 'required', acceptance: ['value is fixed'], checks: ['node test/check.mjs'], terms: [] } } },
    } })
  await p.addTask({ check: { cmd: 'node test/check.mjs', timeoutSec: 5 }, requirements: ['value'], acceptance: ['value is fixed'] })
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.equal(p.task('fix').status, 'accepted')
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  let state = loadState(p.ctx)
  assert.equal(state.missionEvidence.passed, true)
  assert.equal(state.goalMet, null, 'a finished task does not cancel the requested work horizon')
  changeState(p.ctx, state, (s) => { s.missionStartedAt = new Date(Date.now() - 7200000).toISOString() })
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  state = loadState(p.ctx)
  assert.equal(state.goalMet.commit, state.integration)
  assert.equal(state.missionEvidence.commit, state.integration)
})
test('manager recovery requires a successful diagnostic, persists advice and cannot reset its own lifetime budget', async () => {
  const probe = `for(const e of [{type:'assertion',id:'ready',status:'pass'},{type:'complete',status:'pass'}]) console.log('RATCHET_CHECK '+JSON.stringify({version:1,runId:process.env.RATCHET_CHECK_RUN_ID,...e}))`
  const p = await startProject({ agents: { w: "write('src/fix.txt','wrong')" }, config: {
    manager: { maxRecoveriesPerTask: 1 }, checks: { probe: { adapter: 'events', argv: [process.execPath, '-e', probe], requiredAssertions: ['ready'], artifacts: [], context: {} } },
  } })
  await p.addTask(); await p.tick()
  assert.equal(p.task('fix').status, 'failed')
  const state = loadState(p.ctx)
  changeState(p.ctx, state, (s) => { s.manager = { recoveries: {} } })
  const action = { kind: 'retry', taskId: 'fix', observation: 'Worker made an incorrect edit.', reason: 'The original requirement remains unsatisfied.', approach: 'Use the exact required value, not a synonym.', probe: 'probe', expect: 'pass' }
  assert.equal((await applyManagerAction(p.ctx, action, { state })).applied, true)
  assert.equal(p.task('fix').status, 'ready')
  assert.equal(p.task('fix').managerAdvice.approach, action.approach)
  await p.tick()
  assert.equal(p.task('fix').status, 'failed')
  assert.equal((await applyManagerAction(p.ctx, action, { state: loadState(p.ctx) })).applied, false)
})

test('a red stale regression harness is repaired and reviewed without editing already-correct product code', async () => {
  const cmd = 'sh tests/check.sh'
  const p = await startProject({
    files: { 'src/fix.txt': 'fixed\n', 'tests/check.sh': 'grep -qx obsolete src/fix.txt\n' },
    agents: {
      p: "write('tests/check.sh','grep -qx fixed src/fix.txt\\n');out('testfix',{summary:'Repair obsolete expected value',files:['tests/check.sh']})",
      v: "out('testfix-review',{verdict:'pass',findings:[]})",
    },
    config: (repo) => {
      const good = repo.rev('HEAD')
      repo.write('src/fix.txt', 'broken\n'); const bad = repo.commit('seed actual product failure')
      repo.git('reset', '--hard', good)
      return { roles: { worker: [], planner: 'p', verifier: 'v' }, verification: { mode: 'off' }, project: { protected: ['tests/**'], regression: { cmd } }, testFixes: { approval: 'reviewer', controls: { [cmd]: { good, bad } } } }
    },
  })
  await p.addTask({ check: { cmd, timeoutSec: 5 } })
  const probe = "if grep -q obsolete tests/check.sh; then echo 'RATCHET-VIOLATION: obsolete expectation'; exit 1; fi"
  markCheckBroken(p.ctx, p.task('fix'), { by: 'sizing', problems: [{ claim: 'obsolete expectation', files: ['tests/check.sh'], evidence: [{ cmd: probe, expect: 'fail' }], violations: ['RATCHET-VIOLATION: obsolete expectation'] }] })
  const result = await runTestFix(p.ctx, { taskId: 'fix' })
  assert.equal(result.result, 'applied', JSON.stringify(result))
  assert.equal(p.git('show', 'ratchet/integration:src/fix.txt').trim(), 'fixed')
  assert.match(p.git('show', 'ratchet/integration:tests/check.sh'), /grep -qx fixed/)
})

test('a sealed-registry test repair cannot pass with a TAP failure and exit zero', async () => {
  const cmd = 'sh tests/check.sh'
  // Exact digest of JSON.stringify([]), independently computed by Node at fixture construction.
  const { createHash } = await import('node:crypto')
  const digest = createHash('sha256').update('[]').digest('hex')
  const repaired = `printf '%s\\n' 'TAP version 13' '# RATCHET_MIGRATION_REGISTRY_SHA256 ${digest}' 'not ok 1 - broken expectation' '1..1'\\nexit 0\\n`
  const p = await startProject({
    files: { 'src/fix.txt': 'fixed\n', 'tests/check.sh': "echo 'obsolete test'; exit 1\n" },
    agents: {
      p: `write('tests/check.sh', ${JSON.stringify(repaired)});out('testfix',{summary:'Repair obsolete expected value',files:['tests/check.sh']})`,
      v: "out('testfix-review',{verdict:'pass',findings:[]})",
    },
    config: (repo) => {
      const good = repo.rev('HEAD')
      repo.write('src/fix.txt', 'broken\n'); const bad = repo.commit('seed actual product failure')
      repo.git('reset', '--hard', good)
      return { roles: { worker: [], planner: 'p', verifier: 'v' }, verification: { mode: 'off' }, project: { protected: ['tests/**'], regression: { cmd, format: 'tap', migration: { cmd: 'true', timeoutSec: 20, baseline: good, retiredFiles: [] } } }, testFixes: { approval: 'reviewer', controls: { [cmd]: { good, bad } } } }
    },
  })
  await p.addTask({ check: { cmd, timeoutSec: 5 } })
  const probe = "if grep -q obsolete tests/check.sh; then echo 'RATCHET-VIOLATION: obsolete expectation'; exit 1; fi"
  markCheckBroken(p.ctx, p.task('fix'), { by: 'sizing', problems: [{ claim: 'obsolete expectation', files: ['tests/check.sh'], evidence: [{ cmd: probe, expect: 'fail' }], violations: ['RATCHET-VIOLATION: obsolete expectation'] }] })
  const result = await runTestFix(p.ctx, { taskId: 'fix' })
  assert.notEqual(result.result, 'applied', JSON.stringify(result))
  assert.match(p.git('show', 'ratchet/integration:tests/check.sh'), /obsolete test/)
})
