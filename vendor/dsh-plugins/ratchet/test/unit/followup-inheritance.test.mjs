/**
 * NX-10 (QUALITY.md Q10, FLOW.md F6.3): a follow-up keeps what its parent is. A test steward's follow-up must touch
 * the tests it fixes, a refactorer's faces the whole suite and the licence (QUALITY.md Q2), a rewrite's carries its
 * kill set, and a task with a look keeps it. Before, every follow-up was a builder.
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { loadTask } from '../../src/ledger.mjs'
import { splitReportedChecks } from '../../src/verifier.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'

after(() => cleanup())

const REPORT = { status: 'blocked', summary: 'stuck', blocker: 'the hidden check V1 and the task\'s check cannot both pass', request: '', resumeCondition: '', verification: [] }
const PRESERVE = [{ cmd: 'node --test test/a.test.mjs', timeoutSec: 60, mutant: { path: 'src/a.mjs', id: 'm1', line: 3, column: 9, operator: 'flip', before: '<', after: '>=' } }]

/** A task of the given fields with a reviewer's hidden check V1, a round after the review that added it; its worker reported a block about V1. */
async function splitFrom(fields) {
  const project = await makeProject({ config: { verification: { lateFindings: 'defer' } } })
  project.ctx.integrity.write(join(project.ctx.paths.heldoutCheckDir('T0001', 'V1'), 'probe.sh'), 'echo "RATCHET-VIOLATION: input x; expected y; observed z"; exit 1\n')
  const task = project.task({ id: 'T0001', acceptance: ['the value is new'], extraChecks: [{ id: 'V1', origin: 'verifier', acceptance: 0, cmd: 'sh probe.sh', timeoutSec: 20 }], ...fields }, { status: 'running' })
  const [moved] = splitReportedChecks(project.ctx, { task: { ...task, verifyRounds: 1 }, report: REPORT }) ?? []
  assert.ok(moved, 'the check was split off')
  return loadTask(project.ctx, moved.followUp)
}

test('a test steward\'s follow-up is a test steward, in its scope', async () => {
  const followUp = await splitFrom({ profile: 'test-steward', scope: ['test/**'] })
  assert.deepEqual([followUp.origin, followUp.profile, followUp.scope], ['verifier', 'test-steward', ['test/**']])
})

test('a refactorer\'s follow-up is a refactorer: its gate runs the whole suite and the licence', async () => {
  const followUp = await splitFrom({ profile: 'refactorer' })
  assert.equal(followUp.profile, 'refactorer')
})

test('a rewrite\'s follow-up rewrites the same files, bound to the same kill set; a task\'s look stays with its follow-up', async () => {
  const followUp = await splitFrom({ profile: 'test-steward', scope: ['test/**'], rewrites: ['test/a.test.mjs'], preserve: PRESERVE, look: { cmd: 'node look.mjs', timeoutSec: 30 } })
  assert.deepEqual(followUp.rewrites, ['test/a.test.mjs'])
  assert.deepEqual(followUp.preserve, PRESERVE)
  assert.deepEqual(followUp.look, { cmd: 'node look.mjs', timeoutSec: 30 })
})

test('a builder\'s follow-up is a builder, as before', async () => {
  const followUp = await splitFrom({})
  assert.equal(followUp.profile ?? 'builder', 'builder')
  assert.equal(followUp.rewrites ?? null, null)
})
