import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createManualClock } from '../../src/clock.mjs'
import { RatchetError, exitCodeFor } from '../../src/errors.mjs'
import { jsonText } from '../../src/fsx.mjs'
import { createIntegrity } from '../../src/integrity.mjs'
import { createPaths } from '../../src/paths.mjs'
import { STATE_VERSION, defaultState, loadState, normalizeState, saveState, updateState } from '../../src/state.mjs'

const created = []
function tmp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet state ')))
  created.push(dir)
  return dir
}
after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

const sha = (data) => createHash('sha256').update(data).digest('hex')

/** The parts of a context the state module uses. */
function makeCtx({ now = '2026-07-08T23:59:30.000Z' } = {}) {
  const root = tmp()
  const paths = createPaths({ stateDir: join(root, 'state dir'), workRoot: join(root, 'work') })
  return { paths, clock: createManualClock({ now }), integrity: createIntegrity({ paths }) }
}

const invalid = (pattern) => (error) => {
  assert.ok(error instanceof RatchetError, String(error))
  assert.equal(error.code, 'E_STATE_INVALID')
  assert.equal(exitCodeFor(error), 1)
  if (pattern) assert.match(error.message, pattern)
  return true
}

/** Strip // comments from JSONC without touching strings. */
function stripJsonComments(text) {
  let out = ''
  let inString = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      out += ch
      if (ch === '\\') out += text[++i]
      else if (ch === '"') inString = false
    } else if (ch === '"') {
      inString = true
      out += ch
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
      out += '\n'
    } else {
      out += ch
    }
  }
  return out
}

test('the default state is the state.json block of DESIGN.md section 5.3', () => {
  const design = readFileSync(fileURLToPath(new URL('../../docs/DESIGN.md', import.meta.url)), 'utf8')
  const section = design.slice(design.indexOf('### 5.3 `state.json`'))
  const block = section.slice(section.indexOf('```jsonc') + '```jsonc'.length)
  const documented = JSON.parse(stripJsonComments(block.slice(0, block.indexOf('```'))))
  const state = defaultState({ day: '2026-07-08' })
  assert.deepEqual(Object.keys(state), Object.keys(documented), 'the same keys, in the same order')
  // The block shows placeholders where a real value goes: the integration tip and the budget day.
  assert.equal(documented.integration, '<sha>')
  assert.equal(documented.budget.day, 'YYYY-MM-DD')
  assert.deepEqual({ ...state, integration: '<sha>', budget: { ...state.budget, day: 'YYYY-MM-DD' } }, documented)
  assert.equal(state.integration, null, 'no integration tip until init records one')
  assert.equal(state.budget.day, '2026-07-08')
  assert.equal(STATE_VERSION, 1)
  assert.notEqual(defaultState({ day: 'x' }).holds, defaultState({ day: 'x' }).holds, 'every call returns fresh objects')
})

test('loadState gives the defaults when there is no state.json, with the budget day taken from the clock in UTC', () => {
  const ctx = makeCtx({ now: '2026-07-08T23:59:30.000Z' })
  assert.deepEqual(loadState(ctx), defaultState({ day: '2026-07-08' }))
  ctx.clock.advance(60_000)
  assert.equal(loadState(ctx).budget.day, '2026-07-09')
  assert.ok(!existsSync(ctx.paths.state()), 'loading writes nothing')
})

test('saveState writes state.json through the sealed-write helper and loadState reads it back', () => {
  const ctx = makeCtx()
  const state = loadState(ctx)
  state.tick = 7
  state.integration = 'a'.repeat(40)
  state.integrating = { taskId: 'T0001', attempt: 2, from: 'a'.repeat(40), to: 'b'.repeat(40), receipt: 'evidence/T0001/2/gate.json' }
  state.holds.push({ kind: 'review-queue', reason: 'too many', since: '2026-07-08T00:00:00.000Z' })
  state.budget.frontierCalls = 3
  state.budget.frontierUsd = 1.25
  state.baselines['a'.repeat(40)] = { state: 'pass', exitCode: 0, passCount: 12, passed: [], failed: [], at: 'now' }
  const written = saveState(ctx, state)
  assert.deepEqual(written, state)

  const text = readFileSync(ctx.paths.state(), 'utf8')
  assert.equal(text, jsonText(state), 'two-space JSON with a trailing newline')
  assert.equal(ctx.integrity.manifest().files['state.json'], sha(text), 'the manifest holds the hash of what was written')
  assert.equal(ctx.integrity.verify().ok, true)
  assert.deepEqual(loadState(ctx), state)

  state.tick = 8
  saveState(ctx, state)
  assert.equal(loadState(ctx).tick, 8)
  assert.equal(ctx.integrity.verify().ok, true)
})

test('loading fills in defaults for keys an older file lacks and keeps keys it does not know', () => {
  const ctx = makeCtx()
  ctx.integrity.writeJson(ctx.paths.state(), { version: 1, tick: 4, roleFailures: { audit: 2 }, budget: { day: '2026-01-02', frontierCalls: 9 }, futureKey: { kept: true } })
  const state = loadState(ctx)
  assert.equal(state.tick, 4)
  assert.deepEqual(state.roleFailures, { audit: 2, plan: 0 })
  assert.deepEqual(state.budget, { day: '2026-01-02', frontierCalls: 9, frontierUsd: 0 }, 'the stored budget day is kept; rolling it is the tick\'s job')
  assert.deepEqual(state.futureKey, { kept: true })
  assert.deepEqual(state.holds, [])
  assert.equal(state.consecutiveCrashes, 0)
  assert.equal(state.goalCheckedCommit, null)
  for (const key of Object.keys(defaultState({ day: 'x' }))) assert.ok(key in state, `${key} is present`)
})

test('a state.json that is not a state document is an error, on load and on save', () => {
  const ctx = makeCtx()
  const put = (text) => {
    mkdirSync(dirname(ctx.paths.state()), { recursive: true })
    writeFileSync(ctx.paths.state(), text)
  }
  put('{ "version": 1, "tick": ')
  assert.throws(() => loadState(ctx), invalid(/not valid JSON/))
  put('[]')
  assert.throws(() => loadState(ctx), invalid(/must be a JSON object/))
  put(jsonText({ version: 2 }))
  assert.throws(() => loadState(ctx), invalid(/version must be 1/))
  put(jsonText({ version: 1, tick: -1, consecutiveCrashes: 1.5, holds: 'none', budget: { day: 'today', frontierCalls: -1, frontierUsd: 'lots' }, halted: 'yes', integration: 5 }))
  assert.throws(() => loadState(ctx), (error) => {
    invalid()(error)
    for (const name of ['tick', 'consecutiveCrashes', 'holds', 'budget.day', 'budget.frontierCalls', 'budget.frontierUsd', 'halted', 'integration']) {
      assert.ok(error.details.problems.some((problem) => problem.startsWith(name)), `a problem names ${name}: ${error.details.problems}`)
    }
    return true
  })

  rmSync(ctx.paths.state())
  const good = loadState(ctx)
  for (const bad of [null, [], 'state', { ...good, version: 3 }, { ...good, tick: '7' }, { ...good, roleFailures: { audit: -1, plan: 0 } }, { ...good, baselines: [] }]) {
    assert.throws(() => saveState(ctx, bad), invalid())
  }
  assert.ok(!existsSync(ctx.paths.state()), 'an invalid state is never written')
  assert.throws(() => normalizeState({ version: 1, canary: 3 }, { day: '2026-01-01' }), invalid(/canary/))
})

test('updateState reads, changes and saves in one step, and refuses a state.json changed outside ratchet', () => {
  const ctx = makeCtx()
  const first = updateState(ctx, (state) => {
    state.consecutiveCrashes = 2
  })
  assert.equal(first.consecutiveCrashes, 2, 'a missing file starts from the defaults; the change may be made in place')
  assert.equal(loadState(ctx).consecutiveCrashes, 2)
  const second = updateState(ctx, (state) => ({ ...state, consecutiveCrashes: 0, failedAttemptsSinceProgress: 0, tick: state.tick + 1 }))
  assert.equal(second.tick, 1)
  assert.deepEqual(loadState(ctx), second)
  assert.equal(ctx.integrity.verify().ok, true)
  assert.throws(() => updateState(ctx, (state) => ({ ...state, tick: -5 })), invalid(/tick/))
  assert.equal(loadState(ctx).tick, 1, 'an invalid change is not written')

  writeFileSync(ctx.paths.state(), jsonText({ ...second, budget: { ...second.budget, frontierCalls: 0, frontierUsd: 0 }, tick: 99 }))
  assert.throws(() => updateState(ctx, (state) => state), (error) => error instanceof RatchetError && error.code === 'E_INTEGRITY_VIOLATION' && error.details.paths[0] === 'state.json')
  assert.equal(JSON.parse(readFileSync(ctx.paths.state(), 'utf8')).tick, 99, 'nothing was written over the tampered file')
  assert.deepEqual(ctx.integrity.verify().paths, ['state.json'])
})

test('openCharges, the budget\'s frontier charges not settled yet, is not a key of the default state; when present it must be a list of charges', () => {
  assert.equal('openCharges' in defaultState({ day: '2026-01-01' }), false)
  const charge = { id: 'c-1', role: 'worker', runner: 'w', day: '2026-01-01', usd: 0.5, startedAt: '2026-01-01T00:00:00.000Z', lockToken: 't' }
  assert.deepEqual(normalizeState({ version: 1, openCharges: [charge] }, { day: '2026-01-01' }).openCharges, [charge])
  assert.deepEqual(normalizeState({ version: 1, openCharges: [] }, { day: '2026-01-01' }).openCharges, [])
  for (const bad of ['none', [null], [{ role: 'worker' }], [{ ...charge, id: '' }]]) {
    assert.throws(() => normalizeState({ version: 1, openCharges: bad }, { day: '2026-01-01' }), invalid(/openCharges/))
  }
})
