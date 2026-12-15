import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { evidenceCollector, EVENT_PREFIX } from '../../src/evidence.mjs'
import { runStep, stepReceipt } from '../../src/regression.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'

after(cleanup)
const policy = { adapter: 'godot', argv: ['node', 'probe.mjs'], requiredAssertions: ['spawn', 'move'], artifacts: [], context: { renderer: 'hardware' } }
const emit = (collector, event) => collector.feed(Buffer.from(EVENT_PREFIX + JSON.stringify({ version: 1, runId: collector.runId, ...event }) + '\n'))
function valid(c) {
  emit(c, { type: 'context', values: { renderer: 'hardware' } })
  for (const id of policy.requiredAssertions) emit(c, { type: 'assertion', id, status: 'pass' })
  emit(c, { type: 'complete', status: 'pass' })
}
test('Platformer replay: green summary cannot hide script errors outside the output tail', () => {
  const c = evidenceCollector(policy)
  c.feed(Buffer.from('SCRIPT ERROR: invalid health\n' + 'ordinary output\n'.repeat(10000)))
  valid(c)
  assert.equal(c.finish({ state: 'pass', exitCode: 0 }).state, 'fail')
})
test('zero assertions, skipped movement, wrong renderer and missing completion never pass', () => {
  for (const variant of ['zero', 'skip', 'renderer', 'incomplete', 'stale']) {
    const c = evidenceCollector(policy)
    if (variant === 'stale') emit(c, { type: 'context', runId: 'old', values: { renderer: 'hardware' } })
    else emit(c, { type: 'context', values: { renderer: variant === 'renderer' ? 'dummy' : 'hardware' } })
    if (variant !== 'zero') for (const id of policy.requiredAssertions) emit(c, { type: 'assertion', id, status: variant === 'skip' ? 'skip' : 'pass' })
    if (variant !== 'incomplete') emit(c, { type: 'complete', status: 'pass' })
    assert.equal(c.finish({ state: 'pass', exitCode: 0 }).state, 'fail', variant)
  }
})
test('valid evidence cannot promote failure, timeout or cancellation', () => {
  for (const state of ['fail', 'undetermined']) {
    const c = evidenceCollector(policy); valid(c)
    assert.equal(c.finish({ state }).state, state)
  }
})
test('managed argv cannot be masked by the successful tail of a shell pipeline', async () => {
  const p = await makeProject({ config: { checks: { 'misleading | true': { ...policy, argv: [process.execPath, '-e', 'process.exit(7)'] } } } })
  const r = await runStep(p.ctx, { cmd: 'misleading | true', cwd: p.repo, timeoutSec: 5 })
  assert.equal(r.state, 'fail'); assert.equal(r.exitCode, 7)
  assert.ok(stepReceipt(r).evidence.runId)
})
test('real managed adapter receives a fresh nonce and returns a passing receipt', async () => {
  const program = `for (const e of [{type:'context',values:{renderer:'hardware'}},{type:'assertion',id:'spawn',status:'pass'},{type:'assertion',id:'move',status:'pass'},{type:'complete',status:'pass'}]) console.log('RATCHET_CHECK '+JSON.stringify({version:1,runId:process.env.RATCHET_CHECK_RUN_ID,...e}))`
  const p = await makeProject({ config: { checks: { probe: { ...policy, argv: [process.execPath, '-e', program] } } } })
  const a = await runStep(p.ctx, { cmd: 'probe', cwd: p.repo, timeoutSec: 5 })
  const b = await runStep(p.ctx, { cmd: 'probe', cwd: p.repo, timeoutSec: 5 })
  assert.equal(a.state, 'pass'); assert.equal(b.state, 'pass')
  assert.notEqual(a.evidence.runId, b.evidence.runId)
})
