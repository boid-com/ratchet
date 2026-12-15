/**
 * FL-3, what width costs (FLOW.md F3.1 measure fields): an integration conflict and a replay carry the areas they
 * are between, and `ratchet flow` counts them per pair of areas. The brief's criterion 4.
 */
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { setAreas } from '../../src/areas.mjs'
import { flowMeasures } from '../../src/flow.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(() => cleanup())

const FILES = { 'lib/a1.txt': 'broken\n', 'cli/b1.txt': 'broken\n', 'test/keep.txt': 'kept\n' }
const AREAS = { areas: [{ name: 'lib', paths: ['lib/**'] }, { name: 'cli', paths: ['cli/**'] }] }
// a1 is quick; b1 is slow, so a1 is integrated while b1 runs. b1's check also says that lib/a1.txt is not fixed
// yet (a coupling between the areas that their scopes do not show), so on top of a1 it fails: a conflict.
const WORKER = "await sleep(TASK_ID === 'b1' ? 1500 : 200)\nwrite(TASK_ID === 'a1' ? 'lib/a1.txt' : 'cli/b1.txt', 'fixed\\n')"

test('criterion 4: an integration conflict between two areas is journaled with both areas and counted by ratchet flow', async () => {
  const p = await startProject({ files: FILES, agents: { w: WORKER }, config: { parallel: { max: 2, pipeline: true, inFlight: 2 }, areas: { enforce: 'on' }, tick: { maxAttempts: 2 } } })
  setAreas(p.ctx, AREAS, { by: 'human' })
  await p.addTask({ id: 'a1', area: 'lib', priority: 1, check: { cmd: 'grep -qx fixed lib/a1.txt', timeoutSec: 30 } })
  await p.addTask({ id: 'b1', area: 'cli', priority: 2, check: { cmd: 'grep -qx fixed cli/b1.txt && ! grep -qx fixed lib/a1.txt', timeoutSec: 30 } })
  await p.tick()
  assert.equal(p.task('a1').status, 'accepted')
  const conflict = p.events('attempt.end', 'b1').find((event) => event.outcome === 'integration-conflict')
  assert.ok(conflict !== undefined, `b1 ended ${p.events('attempt.end', 'b1').map((event) => event.outcome).join(', ')}`)
  assert.deepEqual(conflict.areas, { own: 'cli', others: ['lib'] })
  const flow = flowMeasures(p.journal(), { now: Date.now() })
  assert.deepEqual(flow.areas.pairs, [{ areas: ['cli', 'lib'], conflicts: 1, replays: 0 }])
})

test('with areas off, the events and the measures carry no areas (FL-2\'s JSON is unchanged)', async () => {
  const p = await startProject({ files: FILES, agents: { w: WORKER }, config: { parallel: { max: 2, pipeline: true, inFlight: 2 }, tick: { maxAttempts: 2 } } })
  await p.addTask({ id: 'a1', priority: 1, scope: ['lib/**'], check: { cmd: 'grep -qx fixed lib/a1.txt', timeoutSec: 30 } })
  await p.addTask({ id: 'b1', priority: 2, scope: ['cli/**'], check: { cmd: 'grep -qx fixed cli/b1.txt && ! grep -qx fixed lib/a1.txt', timeoutSec: 30 } })
  await p.tick()
  const ends = p.events('attempt.end')
  assert.ok(ends.some((event) => event.outcome === 'integration-conflict'), 'the same conflict happens without areas')
  assert.ok(ends.every((event) => event.areas === undefined))
  assert.ok(p.events('integrate.result').every((event) => event.areas === undefined))
  assert.equal(flowMeasures(p.journal(), { now: Date.now() }).areas, undefined)
})
