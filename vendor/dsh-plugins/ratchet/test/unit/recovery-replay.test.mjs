import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { createMonitor } from '../../src/monitor.mjs'
import { diagnoseFailure } from '../../src/diagnosis.mjs'
import { verifyRepairControls } from '../../src/repair-controls.mjs'
import { makeProject, cleanup } from '../helpers/unit-project.mjs'
import { createContext } from '../../src/context.mjs'
after(cleanup)
test('equivalent diagnostics survive changing commands and cosmetic file edits', async () => {
  let now = 0, hash = 'a'; const killed = []
  const m = createMonitor({ role: 'worker', limits: { identicalCallKillAt: 0, identicalErrorKillAt: 0, stallSeconds: 100, silenceSeconds: 100, timeSeconds: 200, failureFamilyKillAt: 2 }, clock: { mono: () => now }, hash: async () => hash, onKill: (reason) => killed.push(reason) })
  await m.prime()
  m.event({ type: 'tool_result', diagnosticText: 'SCRIPT ERROR: invalid property health at 41' })
  hash = 'new-documentation'; now += 1; await m.poll()
  m.event({ type: 'tool_result', diagnosticText: 'SCRIPT ERROR: invalid property health at 48' })
  assert.deepEqual(killed, ['error-loop'])
  m.stop()
})
test('a bounded outstanding tool is not killed just because the working tree is unchanged', async () => {
  let now = 0; const killed = []
  const m = createMonitor({ role: 'worker', limits: { identicalCallKillAt: 0, identicalErrorKillAt: 0, stallSeconds: 1, silenceSeconds: 1, timeSeconds: 10, jobAwareStall: true }, clock: { mono: () => now }, hash: async () => 'same', onKill: (reason) => killed.push(reason) })
  await m.prime(); m.event({ type: 'tool_call', id: 'build', name: 'bash', input: {} })
  now = 5000; await m.poll(); assert.deepEqual(killed, [])
  now = 11000; await m.poll(); assert.deepEqual(killed, ['timeout'])
  m.stop()
})
test('diagnosis separates capability and API failures from authorization', () => {
  assert.equal(diagnoseFailure('cannot open display').family, 'capability')
  assert.equal(diagnoseFailure('Invalid access to property health').family, 'api-or-harness')
  assert.equal(diagnoseFailure('approval required').recoverable, false)
})
test('stale harness repair must pass good code and reject a seeded real defect', async () => {
  const p = await makeProject({ files: { 'src/value.txt': 'correct', 'test/check.sh': 'grep -qx obsolete src/value.txt' } })
  const good = p.head
  p.write('src/value.txt', 'broken'); const bad = p.commit('seed genuine defect')
  p.write('test/check.sh', 'grep -qx correct src/value.txt'); const fixed = p.commit('repair obsolete test')
  const ctx = createContext({ repo: p.repo, stateDir: p.ctx.stateDir, config: { ...p.ctx.config, testFixes: { approval: 'reviewer', controls: { 'sh test/check.sh': { good, bad } } } } })
  const args = { task: { check: { cmd: 'sh test/check.sh', timeoutSec: 3 } }, fix: { files: ['test/check.sh'], contractFiles: [] }, commit: fixed, contractCommit: null }
  assert.equal((await verifyRepairControls(ctx, args)).passed, true)
  p.write('test/check.sh', 'true'); const weakened = p.commit('weakened test')
  assert.equal((await verifyRepairControls(ctx, { ...args, commit: weakened })).passed, false)
})
