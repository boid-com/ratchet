/**
 * The systemd units of resource-isolated jobs say who started them: a unit started by Ratchet's own test run is
 * named `ratchet-test-…`, never `ratchet-<uuid>` like a real run's, and every unit's description names its
 * directory (19 Nov: 58 test units killed at their 96 MiB cap were read as a real run's).
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { prepareResourceJob, unitPrefix } from '../../src/resources.mjs'

test('the prefix: a plain lower-case name from RATCHET_UNIT_PREFIX, else "ratchet"', () => {
  assert.equal(unitPrefix({}), 'ratchet')
  assert.equal(unitPrefix({ RATCHET_UNIT_PREFIX: 'ratchet-test' }), 'ratchet-test')
  for (const bad of ['', 'Ratchet', '-x', 'a b', 'a/b', 'x'.repeat(41), '../ratchet']) assert.equal(unitPrefix({ RATCHET_UNIT_PREFIX: bad }), 'ratchet', bad)
})

test('a unit is named with the prefix and describes its directory; the test runner gives every suite the prefix', { skip: process.platform !== 'linux' }, async () => {
  const before = process.env.RATCHET_UNIT_PREFIX
  process.env.RATCHET_UNIT_PREFIX = 'ratchet-test'
  const job = prepareResourceJob({ argv: ['true'], cwd: '/tmp/some project', env: {}, timeoutMs: 1000, limits: { backend: 'systemd', memoryMiB: 0, maxProcesses: 0, cpuPercent: 0, leaseSeconds: 1 } })
  try {
    assert.match(job.id, /^ratchet-test-[0-9a-f-]{36}$/)
    assert.ok(job.argv.includes(`--unit=${job.id}`))
    assert.ok(job.argv.includes('--description=ratchet job in /tmp/some project'))
  } finally {
    await job.cleanup()
    if (before === undefined) delete process.env.RATCHET_UNIT_PREFIX
    else process.env.RATCHET_UNIT_PREFIX = before
  }
  const runner = readFileSync(new URL('../run.mjs', import.meta.url), 'utf8')
  assert.match(runner, /RATCHET_UNIT_PREFIX: 'ratchet-test'/, 'test/run.mjs sets the prefix for every suite it starts')
})
