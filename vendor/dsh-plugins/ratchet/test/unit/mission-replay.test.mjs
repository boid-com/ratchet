import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { missionProblems, checkMission, missionHash } from '../../src/mission.mjs'
import { startProject, cleanup } from '../helpers/unit-tick.mjs'
after(cleanup)
const goal = 'Two mid-level checkpoints. No gamepad support. Complete the campaign.'
const requirement = { source: 'Two mid-level checkpoints.', disposition: 'required', acceptance: ['two checkpoints excluding spawn'], checks: ['checkpoints'], terms: [] }
const checks = { checkpoints: { adapter: 'events', argv: [process.execPath, '-e', 'console.log("SUMMARY 25/25 passed")'], requiredAssertions: ['two-midpoints'], artifacts: [], context: {} } }
const config = { mission: { enforce: true, requirements: { checkpoints: requirement, gamepad: { source: 'No gamepad support.', disposition: 'excluded', acceptance: [], checks: [], terms: ['gamepad', 'virtual controller'] } } }, checks }
test('original exclusions and acceptance cannot be replaced by a derived checklist', async () => {
  const p = await startProject({ goal, config })
  const task = { title: 'Checkpoints', goal: 'add checkpoints', requirements: ['checkpoints'], acceptance: requirement.acceptance }
  assert.deepEqual(missionProblems(p.ctx, task), [])
  assert.match(missionProblems(p.ctx, { ...task, title: 'Virtual controller', requirements: ['gamepad'] }).join(), /excluded|exclusion/)
  assert.match(missionProblems(p.ctx, { ...task, acceptance: ['two checkpoints including spawn'] }).join(), /missing original acceptance/)
  assert.match(missionProblems(p.ctx, { ...task, requirements: [] }).join(), /reference/)
})
test('real task admission refuses excluded work before running its check', async () => {
  const p = await startProject({ goal, config })
  const { submitTasks } = await import('../../src/contract.mjs')
  const [r] = await submitTasks(p.ctx, [{ title: 'Gamepad', goal: 'virtual controller', requirements: ['gamepad'], check: { cmd: 'false', timeoutSec: 2 } }], { origin: 'human' })
  assert.equal(r.admitted, false)
  assert.match(r.detail, /excluded|exclusion/)
})
test('modeled progress and a green summary cannot complete the actual mission', async () => {
  const p = await startProject({ goal, config })
  const r = await checkMission(p.ctx, { cwd: p.dir, commit: p.head })
  assert.equal(r.passed, false)
  assert.equal(r.requirements.gamepad.state, 'not-applicable')
  assert.equal(r.requirements.checkpoints.state, 'fail')
  assert.equal(r.policyHash, missionHash(p.ctx.config))
})
