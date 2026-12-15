/**
 * FL-17, a run never stands still waiting for a person to ping it (FLOW.md F17). The live run stood halted for
 * 7 h 18 min after a power-off: 4,395 ticks, each writing two journal lines, and nobody told. These tests cover
 * the fixes of F17.4: a halted run stops spinning (one report a period, no state write, nothing applied while
 * the halt stands), its halt is said again each period, and `status` and the digest lead with it.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { createManualClock } from '../../src/clock.mjs'
import { createContext } from '../../src/context.mjs'
import { EXIT } from '../../src/errors.mjs'
import { loadState } from '../../src/state.mjs'
import { runTick } from '../../src/tick.mjs'
import { cleanEnv, cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const FIX = "write('src/fix.txt', 'fixed\\n')"

/** A project with a notify command that logs each event, and a context on a clock the test moves. */
async function haltedProject({ haltRepeatMinutes = 30 } = {}) {
  const p = await startProject({
    agents: { w: FIX },
    config: (repo) => ({ notify: { cmd: `echo "$RATCHET_EVENT|$RATCHET_MESSAGE" >> "${join(repo.aux, 'notify.log')}"`, haltRepeatMinutes }, commands: { inbox: 'on' } }),
  })
  const clock = createManualClock({ now: new Date(Date.now() + 1000) })
  const ctx = createContext({ repo: p.dir, stateDir: join(p.dir, '.ratchet'), config: p.ctx.config, env: cleanEnv(), clock, log: () => {} })
  const tick = () => runTick(ctx, { handleSignals: false })
  const notified = () => {
    try {
      return readFileSync(join(p.aux, 'notify.log'), 'utf8').split('\n').filter(Boolean).map((line) => line.split('|')[0])
    } catch {
      return []
    }
  }
  return { p, ctx, clock, tick, notified }
}

const journalLines = (p) => p.journal().length

describe('a halted run does not spin, and says so (FL-17, F17.4)', () => {
  test('the first skipped tick reports; the ticks of the next 30 minutes write nothing; then one halt.reported line and one reminder', async () => {
    const { p, ctx, clock, tick, notified } = await haltedProject()
    assert.equal(p.run(['halt', 'disk full']).code, 0)
    const before = loadState(ctx).tick

    assert.equal(await tick(), EXIT.STOPPED)
    assert.deepEqual(p.events('tick.skipped').map((event) => event.reason), ['halt'])
    const lines = journalLines(p)
    const counted = loadState(ctx).tick
    assert.equal(counted, before + 1, 'the first skipped tick is counted, as before')

    for (let i = 0; i < 20; i += 1) {
      clock.advance(6_000)
      assert.equal(await tick(), EXIT.STOPPED)
    }
    assert.equal(journalLines(p), lines, 'two minutes of ticks wrote no journal line')
    assert.equal(loadState(ctx).tick, counted, 'and no state')

    clock.advance(30 * 60_000)
    assert.equal(await tick(), EXIT.STOPPED)
    const [reported] = p.events('halt.reported')
    assert.deepEqual([reported.reason, typeof reported.since], ['disk full', 'string'])
    assert.deepEqual(p.journal().slice(lines).map((event) => event.type), ['halt.reported', 'notify'], 'the report and its notification: no cycle line with them')
    assert.ok(notified().includes('halt.reminder'))
    assert.match(readFileSync(join(p.aux, 'notify.log'), 'utf8'), /halt\.reminder\|ratchet is still halted since \S+: disk full\. Nothing runs until "ratchet unhalt"/)

    clock.advance(6_000)
    await tick()
    assert.equal(p.events('halt.reported').length, 1, 'quiet again until the next period')

    // The halt ends: the next tick works as before.
    assert.equal(p.run(['unhalt']).code, 0)
    assert.equal(await tick(), 0)
    assert.equal(p.events('tick.skipped').length, 1)
  })

  test('while a halt stands nothing queued is applied; under a pause it is, as before', async () => {
    const { p, ctx, clock, tick } = await haltedProject()
    assert.equal(p.run(['halt', 'disk full']).code, 0)
    await tick()
    // A request on disk, as a command queued while a cycle held the lock would leave it.
    const { queueRequest } = await import('../../src/requests.mjs')
    queueRequest(ctx, { id: 'R-add', command: 'task add', args: [], options: { id: 'late', title: 'late', goal: 'make it', check: 'test -f src/late.txt', unprotected: true }, json: false, by: null })
    for (const minutes of [1, 31]) {
      clock.advance(minutes * 60_000)
      await tick()
    }
    assert.equal(JSON.parse(readFileSync(p.state('requests', 'R-add.json'), 'utf8')).state, 'queued', 'not applied while halted')

    assert.equal(p.run(['unhalt']).code, 0)
    assert.equal(p.run(['pause']).code, 0)
    clock.advance(60_000)
    await tick()
    assert.equal(JSON.parse(readFileSync(p.state('requests', 'R-add.json'), 'utf8')).state, 'applied', 'a paused cycle applies it')
  })

  test('status and the digest lead with the halt', async () => {
    const { p, tick } = await haltedProject()
    assert.equal(p.run(['halt', 'disk full']).code, 0)
    await tick()
    const status = p.run(['status'])
    assert.match(status.stdout.split('\n')[0], /^HALTED: disk full \(since [^)]+\); nothing runs until "ratchet unhalt"$/)
    const digest = p.run(['digest'])
    assert.match(digest.stdout.split('\n')[0], /^HALTED since \S+: disk full\. Nothing runs until "ratchet unhalt"\.$/)
    const json = JSON.parse(p.run(['status', '--json']).stdout)
    assert.equal(json.halted.reason, 'disk full')
  })
})
