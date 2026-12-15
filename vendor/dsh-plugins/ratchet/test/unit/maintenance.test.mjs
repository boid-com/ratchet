/**
 * NX-7: one policy for the tasks the supervisor makes for itself (QUALITY.md Q6). Every task of origin `steward`
 * is maintenance, as a refactorer's or a test steward's is; one cap (`stewardship.maxPending`), one task per
 * finding at a time and one give-up rule hold for every path that makes one; a survivor's test is run by the
 * regression suite only when the suite is known to be quick. The paths themselves are tested where they live:
 * budgets.test.mjs, flaky.test.mjs, selection.test.mjs, planner.test.mjs, doctor.test.mjs.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULTS } from '../../src/config.mjs'
import { findingStatus, isMaintenance, mintRefusal, queuedMaintenance } from '../../src/maintenance.mjs'
import { testCommandFor } from '../../src/steward.mjs'

const task = (id, over = {}) => ({ id, status: 'ready', origin: 'planner', updatedAt: `2026-11-24T00:00:0${id.at(-1)}.000Z`, ...over })
const config = (stewardship = {}) => ({ ...DEFAULTS, stewardship: { ...DEFAULTS.stewardship, ...stewardship } })

test('every task the supervisor makes for itself is maintenance: a flaky race and a budget task count, a planned builder does not', () => {
  assert.equal(isMaintenance(task('R1', { origin: 'steward', finding: { kind: 'flaky', key: 'flaky:check:T1:main', paths: [] } })), true, 'a race task is a builder of origin steward')
  assert.equal(isMaintenance(task('B1', { origin: 'steward', finding: { kind: 'budget', key: 'budget:map:frame', paths: [] } })), true)
  assert.equal(isMaintenance(task('S1', { origin: 'human', profile: 'refactorer' })), true, 'a profile other than builder is maintenance, whoever made it')
  assert.equal(isMaintenance(task('P1')), false)
  assert.equal(isMaintenance(task('V1', { origin: 'verifier' })), false, 'a review\'s follow-up is the planned work it follows')
  assert.equal(queuedMaintenance([task('B1', { origin: 'steward' }), task('B2', { origin: 'steward', status: 'blocked' }), task('P1')]), 1, 'a blocked task waits for a person, not for a worker')
})

test('one finding, one task at a time; given up after two tasks died since it was last settled', () => {
  const key = 'budget:map:frame'
  const mine = (id, status, statusReason = '') => task(id, { origin: 'steward', status, statusReason, finding: { kind: 'budget', key, paths: [] } })
  assert.equal(findingStatus([], key), 'free')
  assert.equal(findingStatus([mine('T1', 'proposed')], key), 'open')
  assert.equal(findingStatus([mine('T1', 'failed')], key), 'free', 'one dead task: it is asked for once more')
  assert.equal(findingStatus([mine('T1', 'failed'), mine('T2', 'superseded')], key), 'given-up')
  assert.equal(findingStatus([mine('T1', 'accepted')], key), 'settled')
  assert.equal(findingStatus([mine('T1', 'failed'), mine('T2', 'failed'), mine('T3', 'accepted')], key), 'settled', 'deaths before a fix do not count after it')
  assert.equal(findingStatus([mine('T1', 'accepted'), mine('T2', 'failed'), mine('T3', 'rejected')], key), 'given-up', 'two deaths after it do')
  assert.equal(findingStatus([mine('T1', 'superseded', 'kill-set-stale'), mine('T2', 'superseded', 'kill-set-stale')], key), 'free', 'a rewrite withdrawn because its kill set went stale did not die')
})

test('mintRefusal: open, given up, or no room under stewardship.maxPending, whether stewardship is on or not; a settled finding may be asked for again', () => {
  const key = 'budget:map:frame'
  const mine = (id, status) => task(id, { origin: 'steward', status, finding: { kind: 'budget', key, paths: [] } })
  const other = (id) => task(id, { origin: 'steward', finding: { kind: 'flaky', key: `flaky:${id}`, paths: [] } })
  assert.equal(DEFAULTS.stewardship.enabled, false)
  assert.equal(mintRefusal(config(), [], key), null)
  assert.equal(mintRefusal(config(), [mine('T1', 'ready')], key), 'open')
  assert.equal(mintRefusal(config(), [mine('T1', 'failed'), mine('T2', 'failed')], key), 'given-up')
  assert.equal(mintRefusal(config(), [other('F1'), other('F2')], key), 'cap', 'two queued maintenance tasks fill the default maxPending of 2')
  assert.equal(mintRefusal(config({ maxPending: 3 }), [other('F1'), other('F2')], key), null)
  assert.equal(mintRefusal(config(), [mine('T1', 'accepted')], key), null, 'a budget over its bound after a fix is a new regression')
})

test('a survivor\'s test is run by its tests.map entry, else by the regression suite only when the suite is known to take at most mutation.maxSuiteSeconds', () => {
  const base = { ...DEFAULTS, project: { ...DEFAULTS.project, protected: ['test/**'], regression: { ...DEFAULTS.project.regression, cmd: 'npm test', timeoutSec: 900 } } }
  const mapped = { ...base, stewardship: { ...base.stewardship, tests: { ...base.stewardship.tests, map: [{ sources: ['src/a/**'], cmd: 'node --test test/a', timeoutSec: 60 }] } } }
  const limitMs = DEFAULTS.stewardship.mutation.maxSuiteSeconds * 1000
  assert.deepEqual(testCommandFor(mapped, 'src/a/x.mjs', { suiteMs: null }), { cmd: 'node --test test/a', timeoutSec: 60 }, 'the map, whatever the suite takes')
  assert.deepEqual(testCommandFor(mapped, 'src/b/y.mjs', { suiteMs: limitMs }), { cmd: 'npm test', timeoutSec: 900 }, 'a quick suite')
  assert.deepEqual(testCommandFor(mapped, 'src/b/y.mjs', { suiteMs: limitMs + 1 }), { problem: 'suite-too-slow' }, 'its check runs the suite repeat + 2 times, admitted inside the cycle')
  assert.deepEqual(testCommandFor(mapped, 'src/b/y.mjs', { suiteMs: null }), { problem: 'suite-too-slow' }, 'a suite never timed is not known to be quick')
  assert.deepEqual(testCommandFor({ ...base, project: { ...base.project, protected: ['package.json'] } }, 'src/b/y.mjs', { suiteMs: 1 }), { problem: 'no-test-directory-is-protected' })
  assert.deepEqual(testCommandFor({ ...base, project: { ...base.project, regression: { ...base.project.regression, cmd: '' } } }, 'src/b/y.mjs', { suiteMs: 1 }), { problem: 'no-test-command' })
})
