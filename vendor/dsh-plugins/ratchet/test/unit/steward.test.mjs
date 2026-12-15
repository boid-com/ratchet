/**
 * Unit tests for the pure parts of src/steward.mjs (docs/QUALITY.md section Q6): the ranking of
 * findings, the share of worker time maintenance may take, and when the steward is due.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULTS } from '../../src/config.mjs'
import { isMaintenance, queuedMaintenance } from '../../src/maintenance.mjs'
import { findingsOf, maintenanceShare, shellQuote, stewardDue, stewardOrder } from '../../src/steward.mjs'

const config = (stewardship = {}) => ({ ...DEFAULTS, stewardship: { ...DEFAULTS.stewardship, enabled: true, ...stewardship } })
let clock = 0
/** A task with `n` ended attempts, the newest of all tasks made so far. */
const task = (id, { profile, status = 'ready', attempts = 0 } = {}) => ({
  id,
  status,
  ...(profile ? { profile } : {}),
  attempts: Array.from({ length: attempts }, () => ({ runner: 'w', endedAt: `2026-11-19T00:${String(Math.floor(++clock / 60)).padStart(2, '0')}:${String(clock % 60).padStart(2, '0')}.000Z` })),
})

test('a maintenance task is one whose profile is not builder (or one the supervisor made, NX-7: maintenance.test.mjs)', () => {
  assert.equal(isMaintenance({}), false)
  assert.equal(isMaintenance({ profile: 'builder' }), false)
  assert.equal(isMaintenance({ profile: 'refactorer' }), true)
  assert.equal(isMaintenance({ profile: 'test-steward' }), true)
})

test('maintenanceShare: the newest attempts that ended with a worker, by profile', () => {
  assert.deepEqual(maintenanceShare([], 20), { attempts: 0, maintenance: 0, share: 0 })
  const old = task('R1', { profile: 'refactorer', attempts: 3 })
  const builders = task('B1', { attempts: 17 })
  const recent = task('S1', { profile: 'test-steward', attempts: 1 })
  assert.deepEqual(maintenanceShare([old, builders, recent], 20), { attempts: 20, maintenance: 3, share: 0.15 }, 'the oldest attempt fell out of the window')
  assert.equal(maintenanceShare([old, builders, recent], 5).share, 0.2)
  const neverRan = { id: 'X', attempts: [{ runner: null, endedAt: '2026-11-19T09:00:00.000Z' }, { runner: 'w', endedAt: null }] }
  assert.equal(maintenanceShare([neverRan], 20).attempts, 0, 'an attempt without a worker run, or still running, does not count')
})

test('stewardOrder: no maintenance candidate, or no builder candidate, changes nothing', () => {
  const builders = [task('B1'), task('B2')]
  assert.deepEqual(stewardOrder(config(), builders, builders).map((t) => t.id), ['B1', 'B2'])
  const maintenance = [task('R1', { profile: 'refactorer' }), task('S1', { profile: 'test-steward' })]
  assert.deepEqual(stewardOrder(config({ maxShare: 0 }), maintenance, maintenance).map((t) => t.id), ['R1', 'S1'], 'an empty slot is never refused, whatever the share')
})

test('stewardOrder: below the share the next maintenance task goes first; at the share maintenance waits', () => {
  const history = [task('B0', { status: 'merged', attempts: 9 }), task('R0', { profile: 'refactorer', status: 'merged', attempts: 1 })]
  const candidates = [task('B1'), task('R1', { profile: 'refactorer' }), task('B2'), task('S1', { profile: 'test-steward' })]
  const below = stewardOrder(config({ maxShare: 0.15, shareWindow: 20 }), candidates, [...history, ...candidates])
  assert.deepEqual(below.map((t) => t.id), ['R1', 'B1', 'B2', 'S1'], '1 of 10 is below 0.15: one maintenance task is due')
  const at = stewardOrder(config({ maxShare: 0.1, shareWindow: 20 }), candidates, [...history, ...candidates])
  assert.deepEqual(at.map((t) => t.id), ['B1', 'B2'], '1 of 10 is not below 0.1: builders only')
  assert.deepEqual(stewardOrder(config({ maxShare: 0 }), candidates, candidates).map((t) => t.id), ['B1', 'B2'], 'a share of 0 means idle time only')
})

test('stewardOrder: with stewardship off the share does not act, and profiled tasks keep their place', () => {
  const builder = task('B', { attempts: 1 })
  const refactor = task('R', { profile: 'refactorer' })
  const off = { ...DEFAULTS, stewardship: { ...DEFAULTS.stewardship, enabled: false } }
  assert.deepEqual(stewardOrder(off, [builder, refactor], [builder, refactor]).map((t) => t.id), ['B', 'R'])
  assert.deepEqual(stewardOrder(off, [builder, refactor], [builder, { ...refactor, attempts: [{ runner: 'w', endedAt: '2026-11-20T00:00:02Z' }] }]).map((t) => t.id), ['B', 'R'], 'nor does it leave them out')
  assert.deepEqual(stewardOrder(config({ maxShare: 0.15 }), [builder, refactor], [builder, refactor]).map((t) => t.id), ['R', 'B'], 'on, the share decides')
})

test('findingsOf: oversize files by size, then clone clusters by duplicated lines, with stable keys', () => {
  const cluster = (id, duplicatedLines, paths) => ({ id, lines: duplicatedLines, duplicatedLines, occurrences: paths.map((path, i) => ({ path, startLine: 1 + i, endLine: 10 + i })) })
  const findings = findingsOf({
    oversize: [{ path: 'src/b.mjs', lines: 500 }, { path: 'src/a.mjs', lines: 900 }],
    clones: [cluster('aaa', 12, ['src/x.mjs', 'src/y.mjs']), cluster('bbb', 40, ['src/x.mjs', 'src/x.mjs', 'test/z.mjs'])],
  })
  assert.deepEqual(findings.map((f) => f.key), ['oversize:src/a.mjs', 'oversize:src/b.mjs', 'clone:bbb', 'clone:aaa'])
  assert.deepEqual(findings[0], { kind: 'oversize', key: 'oversize:src/a.mjs', paths: ['src/a.mjs'], lines: 900 })
  assert.deepEqual(findings[2].paths, ['src/x.mjs', 'test/z.mjs'], 'each file once')
  assert.deepEqual(findingsOf({ oversize: [], clones: [] }), [])
})

test('shellQuote: plain words stay, everything else is single-quoted', () => {
  assert.equal(shellQuote('src/a-b_c.mjs'), 'src/a-b_c.mjs')
  assert.equal(shellQuote('src/my file.mjs'), "'src/my file.mjs'")
  assert.equal(shellQuote("it's"), "'it'\\''s'")
  assert.equal(shellQuote('$(rm -rf x)'), "'$(rm -rf x)'")
  assert.equal(shellQuote(''), "''")
})

test('queuedMaintenance counts maintenance tasks waiting for a worker; a blocked one waits for a person', () => {
  const tasks = [task('B1'), task('R1', { profile: 'refactorer' }), task('R2', { profile: 'refactorer', status: 'blocked' }), task('S1', { profile: 'test-steward', status: 'running' }), task('S2', { profile: 'test-steward', status: 'merged' })]
  assert.equal(queuedMaintenance(tasks), 2)
})

test('stewardDue: switched on, a tip, room in the queue, and a new tip or work left over', () => {
  const ctx = (stewardship) => ({ config: config(stewardship) })
  const state = (extra = {}) => ({ integration: 'c2', ...extra })
  assert.equal(stewardDue({ config: DEFAULTS }, { state: state(), tasks: [] }), false, 'off by default')
  assert.equal(stewardDue(ctx(), { state: { integration: null }, tasks: [] }), false, 'no integration tip yet')
  assert.equal(stewardDue(ctx(), { state: state(), tasks: [] }), true, 'never ran on this tip')
  assert.equal(stewardDue(ctx(), { state: state({ steward: { commit: 'c1', more: false } }), tasks: [] }), true, 'the tip moved')
  assert.equal(stewardDue(ctx(), { state: state({ steward: { commit: 'c2', more: false } }), tasks: [] }), false, 'done with this tip')
  assert.equal(stewardDue(ctx(), { state: state({ steward: { commit: 'c2', more: true } }), tasks: [] }), true, 'work left over')
  const full = [task('R1', { profile: 'refactorer' }), task('R2', { profile: 'refactorer' })]
  assert.equal(stewardDue(ctx({ maxPending: 2 }), { state: state(), tasks: full }), false, 'the queue is full, whatever else holds')
})
