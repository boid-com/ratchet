import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { writeFileSync, utimesSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { artifactDigest, evidenceCollector, EVENT_PREFIX } from '../../src/evidence.mjs'
import { runnerSlots } from '../../src/pipeline.mjs'
import { makeProject, cleanup } from '../helpers/unit-project.mjs'
import { validateConfig, initConfig } from '../../src/config.mjs'
after(cleanup)
test('stale screenshot and changed artifact cannot satisfy a new run', async () => {
  const p = await makeProject()
  const path = 'shot.png'; p.write(path, 'old screenshot'); utimesSync(join(p.repo, path), 1, 1)
  const policy = { adapter: 'events', requiredAssertions: ['screen'], context: {}, artifacts: [path] }
  const c = evidenceCollector(policy, { cwd: p.repo })
  const emit = (event) => c.feed(Buffer.from(EVENT_PREFIX + JSON.stringify({ version: 1, runId: c.runId, ...event }) + '\n'))
  emit({ type: 'artifact', ...artifactDigest(p.repo, path) })
  emit({ type: 'assertion', id: 'screen', status: 'pass' }); emit({ type: 'complete', status: 'pass' })
  assert.equal(c.finish({ state: 'pass' }).state, 'fail')
})
test('fresh artifacts are preserved by hash after the scratch checkout is removed', async () => {
  const p = await makeProject(); const path = 'frame.png'
  const c = evidenceCollector({ adapter: 'events', requiredAssertions: ['screen'], artifacts: [path] }, { cwd: p.repo })
  await new Promise((r) => setTimeout(r, 5)); p.write(path, 'fresh screenshot')
  const emit = (event) => c.feed(Buffer.from(EVENT_PREFIX + JSON.stringify({ version: 1, runId: c.runId, ...event }) + '\n'))
  emit({ type: 'artifact', ...artifactDigest(p.repo, path) }); emit({ type: 'assertion', id: 'screen', status: 'pass' }); emit({ type: 'complete', status: 'pass' })
  const r = c.finish({ state: 'pass', outputFile: join(p.root, 'evidence', 'run.out') })
  assert.equal(r.state, 'pass'); unlinkSync(join(p.repo, path)); assert.equal(readFileSync(r.evidence.artifacts[0].storedPath, 'utf8'), 'fresh screenshot')
})
test('runner aliases for one provider share capacity', async () => {
  const ctx = { config: { parallel: { max: 1 }, runners: { a: { capacityKey: 'local-provider' }, b: { capacityKey: 'local-provider' } } } }
  const a = runnerSlots(ctx, 'a'), b = runnerSlots(ctx, 'b')
  assert.equal(a, b)
  await a.acquire(); const control = new AbortController(); const waiting = b.acquire(control.signal)
  control.abort(); assert.equal(await waiting, false); a.release()
})
test('hard limits never silently fall back to an unbounded backend; reservations fit the budget', () => {
  assert.throws(() => validateConfig({ ...initConfig(), execution: { backend: 'process', memoryMiB: 128 } }), /hard resource limits/)
  assert.throws(() => validateConfig({ ...initConfig(), execution: { backend: 'systemd', slots: 2, memoryMiB: 128, memoryBudgetMiB: 128 } }), /aggregate/)
})
