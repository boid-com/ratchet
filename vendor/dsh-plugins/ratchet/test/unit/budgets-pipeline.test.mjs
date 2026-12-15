// FLOW.md F8.5 with section 6.4: while a budget measures (it holds the measure lease) no try starts. Under the
// pipeline the dispatcher then waits for a flow to end, or ends its turn; it never asks again at once. A loop that
// asked again at once never yielded to the event loop (no timer fired, the lock's heartbeat stopped) until the tick
// window ran out.
import assert from 'node:assert/strict'
import fs, { readFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { after, test } from 'node:test'
import { measuring } from '../../src/budgets.mjs'
import { acquireResourceLease, jobLease, LEASE_MEASURE } from '../../src/resources.mjs'
import { tmp } from '../helpers/kit.mjs'
import { FIX, cleanup, startProject, waitForScheduledJob } from '../helpers/unit-tick.mjs'

after(cleanup)

const BUDGET = { id: 'map', cmd: 'true', timeoutSec: 60, on: [{ every: '60m' }], confine: false, measurements: [{ name: 'frame', bound: 18, unit: 'ms', worse: 'above' }] }

/** Count the reads of the measure lease's owner file (one per `measuring()` call) while `run` runs. */
async function countingLeaseReads(run) {
  const original = fs.readFileSync
  let reads = 0
  fs.readFileSync = function readFileSync(file, ...rest) {
    if (typeof file === 'string' && file.endsWith('owner.json') && file.includes('leases')) reads += 1
    return original.call(this, file, ...rest)
  }
  syncBuiltinESMExports()
  try {
    const value = await run()
    return { value, reads }
  } finally {
    fs.readFileSync = original
    syncBuiltinESMExports()
  }
}

for (const regression of [null, { cmd: 'true', schedule: 'batched' }]) {
  test(`under the pipeline a measuring budget makes the dispatcher wait, not spin (${regression === null ? 'no suite' : 'batched suite'})`, { timeout: 60_000 }, async (t) => {
    const cache = tmp('ratchet-measure-cache-')
    const p = await startProject({
      agents: { w: FIX },
      config: { parallel: { pipeline: true }, tick: { maxSeconds: 5 }, project: { budgets: [BUDGET], ...(regression === null ? {} : { regression }) } },
      env: { XDG_CACHE_HOME: cache },
    })
    await p.addTask({ id: 'fix' })
    // The scheduled budget waits behind our measurement. Give the slot back and
    // wait for its detached process before the suite removes the temporary project.
    const lease = jobLease(p.ctx.config, LEASE_MEASURE, p.ctx.env)
    const release = await acquireResourceLease(lease, { timeoutSec: 10 })
    t.after(async () => {
      release()
      const end = await waitForScheduledJob(p, 'budget-map')
      assert.equal(end.result, 'ok', JSON.stringify(end))
      assert.equal(measuring(p.ctx), false)
    })
    assert.equal(measuring(p.ctx), true)

    const { value: code, reads } = await countingLeaseReads(() => p.tick())
    assert.equal(code, 0, p.logs.join('\n'))
    assert.ok(reads < 50, `the dispatcher asked ${reads} times whether a budget measures`)
    assert.equal(p.task('fix').status, 'ready', 'no try started while the budget measured')
    assert.equal(p.events('attempt.start', 'fix').length, 0)
    assert.match(readFileSync(p.ctx.paths.checkpoint(), 'utf8'), /a budget is measuring: no try was started/)
  })
}
