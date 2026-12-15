import assert from 'node:assert/strict'
import { test } from 'node:test'
import { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { utimesSync } from 'node:fs'
import { join } from 'node:path'
import { assessJourney, PLAYABLE_SLICE } from '../../src/journey.mjs'
import { runStep } from '../../src/regression.mjs'
import { makeProject, cleanup } from '../helpers/unit-project.mjs'
after(cleanup)
const good = [
  { id: 'launch', packaged: true }, { id: 'new-game', reached: true },
  { id: 'spawn', visible: true, grounded: true, observedFrames: 60, invisibleFrames: 0 },
  { id: 'move', distance: 2 }, { id: 'jump', height: 1 },
  { id: 'respawn', visible: true, grounded: true, seconds: 1 },
]
const grade = (observations) => assessJourney({ steps: PLAYABLE_SLICE, observations }).passed
test('packaged playable journey accepts valid behavior', () => assert.equal(grade(good), true))
test('green unit tests do not excuse hidden hero, unsafe spawn, missing movement or bad package', () => {
  for (const [i, patch] of [[0, { packaged: false }], [2, { visible: false }], [2, { grounded: false }], [2, { invisibleFrames: 5 }], [3, { distance: 0 }], [5, { seconds: 30 }]]) {
    const input = structuredClone(good); Object.assign(input[i], patch)
    assert.equal(grade(input), false, JSON.stringify(patch))
  }
})
test('a screenshot alone and an incomplete or out-of-order journey cannot pass', () => {
  assert.equal(grade([good[2]]), false)
  assert.equal(grade(good.slice(0, -1)), false)
  assert.equal(grade([...good].reverse()), false)
})
test('bot checkpoint/death activity is not campaign completion', () => {
  assert.equal(assessJourney({ steps: [{ id: 'LEVEL_DONE', equals: { level: 'level_04' } }], observations: [{ id: 'checkpoint', deaths: 454 }] }).passed, false)
})

test('the executable journey adapter carries observations and real process failure into the supervisor', async () => {
  for (const exitCode of [0, 7]) {
    const program = `for (const event of ${JSON.stringify(good)}) console.log('RATCHET_OBSERVATION '+JSON.stringify(event));process.exitCode=${exitCode}`
    const p = await makeProject({ config: { checks: { journey: { adapter: 'events', argv: [process.execPath, fileURLToPath(new URL('../../bin/check-adapter.mjs', import.meta.url)), 'test/journey.json'], requiredAssertions: PLAYABLE_SLICE.map((s) => s.id), context: {}, artifacts: [], inputs: ['test/**'] } } } })
    p.write('test/journey.json', JSON.stringify({ mode: 'journey', argv: [process.execPath, '-e', program], timeoutSec: 3 }))
    const result = await runStep(p.ctx, { cmd: 'journey', cwd: p.repo, timeoutSec: 10 })
    assert.equal(result.state, exitCode === 0 ? 'pass' : 'fail', JSON.stringify(result))
  }
})

test('old packaged output cannot be relabeled as a build of the current source', async () => {
  for (const fresh of [false, true]) {
    const program = `for (const event of ${JSON.stringify(good)}) console.log('RATCHET_OBSERVATION '+JSON.stringify(event))`
    const p = await makeProject({ config: { checks: { packaged: { adapter: 'events', argv: [process.execPath, fileURLToPath(new URL('../../bin/check-adapter.mjs', import.meta.url)), 'test/package.json'], requiredAssertions: PLAYABLE_SLICE.map((s) => s.id), artifacts: [], context: {}, inputs: ['test/**'] } } } })
    p.write('payload.bin', 'stale'); utimesSync(join(p.repo, 'payload.bin'), 1, 1)
    p.write('test/package.json', JSON.stringify({ mode: 'journey', build: 'payload.bin', buildArgv: [process.execPath, '-e', fresh ? "require('node:fs').writeFileSync('payload.bin','new payload')" : '0'], argv: [process.execPath, '-e', program], timeoutSec: 3 }))
    const r = await runStep(p.ctx, { cmd: 'packaged', cwd: p.repo, timeoutSec: 10 })
    assert.equal(r.state, fresh ? 'pass' : 'fail', JSON.stringify(r))
    if (fresh) assert.equal(r.evidence.context.buildSourceTree, r.evidence.sourceTree)
  }
})
