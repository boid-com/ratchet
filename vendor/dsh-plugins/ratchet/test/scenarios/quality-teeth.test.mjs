/**
 * Acceptance tests for docs/QUALITY.md section Q13 (teeth at acceptance), through the CLI: after a
 * feature task is accepted, the supervisor asks whether the task's own check would have noticed a bug in
 * the lines it accepted.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { agent, cleanup, initProject, makeRepo } from '../helpers/kit.mjs'

after(() => cleanup())

const js = JSON.stringify
const UNWRITTEN = "export const isAdult = () => { throw new Error('not implemented') }\n"
const WRITTEN = 'export const isAdult = (age) => age >= 18\n'
/** Passes on the implementation and would pass on almost any other: it never looks at the boundary. */
const TOOTHLESS = "import { isAdult } from '../src/age.mjs'\nif (isAdult(40) !== true) process.exit(1)\n"
/** Pins the boundary on both sides. */
const SHARP = "import { isAdult } from '../src/age.mjs'\nif (isAdult(18) !== true || isAdult(17) !== false) process.exit(1)\n"
/** The suite: what already passes. The task's own check is not part of it until the task is done. */
const ALL_TESTS = 'for f in test/suite/*.mjs; do node "$f" || exit 1; done'

function project(check, config = {}) {
  const repo = makeRepo({ files: { 'src/age.mjs': UNWRITTEN, 'test/age.check.mjs': check, 'test/suite/smoke.mjs': "console.log('smoke ok')\n" } })
  initProject(repo, {
    config: {
      roles: { worker: ['w'] },
      runners: { w: agent(repo, 'w', `if (!prompt.includes('about tests only')) write('src/age.mjs', ${js(WRITTEN)})`) },
      project: { protected: ['test/**'], regression: { cmd: ALL_TESTS } },
      plan: { approval: 'contract-gate' },
      stewardship: { enabled: true, tests: { map: [{ sources: ['src/**'], tests: ['test/**'], cmd: ALL_TESTS, timeoutSec: 60 }] } },
      ...config,
    },
  })
  const added = repo.run(['task', 'add', '--id', 'AGE', '--title', 'Adults are 18 or older', '--goal', 'isAdult(age) is true from 18', '--check', 'node test/age.check.mjs', '--accept', 'isAdult(18) is true', '--scope', 'src/**'])
  assert.equal(added.code, 0, added.stdout + added.stderr)
  return repo
}
const teeth = (repo) => repo.journal().filter((event) => event.type === 'task.teeth')

test('a task accepted on a check that would not notice a bug has no teeth, and a test is asked for', () => {
  const repo = project(TOOTHLESS)
  repo.run(['tick'])
  assert.equal(repo.task('AGE').status, 'accepted')
  const [measured] = teeth(repo)
  assert.ok(measured, 'the accepted change was measured against its own check')
  assert.equal(measured.taskId, 'AGE')
  assert.equal(measured.state, 'measured')
  assert.equal(measured.score, 0, 'the boundary and the number can both be wrong without the check noticing')
  assert.ok(measured.survived >= 2)
  assert.equal(repo.readState('state.json').teeth.AGE.score, 0)

  const asked = repo.tasks().find((task) => task.profile === 'test-steward')
  assert.ok(asked, 'a surviving planted bug becomes a test task')
  assert.equal(asked.finding.kind, 'survivor')
  assert.deepEqual(asked.finding.paths, ['src/age.mjs'])
  assert.match(asked.goal, /No test notices this bug in src\/age\.mjs/)

  repo.run(['tick'])
  assert.equal(teeth(repo).length, 1, 'a task is measured once')
  const metrics = repo.json(['metrics'])
  assert.deepEqual([metrics.teeth.tasks, metrics.teeth.withoutTeeth], [1, 1])
})

test('a task accepted on a check that pins the behaviour has teeth, and nothing more is asked', () => {
  const repo = project(SHARP)
  repo.run(['tick'])
  const [measured] = teeth(repo)
  assert.equal(measured.score, 1)
  assert.equal(measured.survived, 0)
  assert.equal(repo.tasks().length, 1)
  assert.deepEqual([repo.json(['metrics']).teeth.tasks, repo.json(['metrics']).teeth.withoutTeeth], [1, 0])
})

test('nothing is measured while the steward is off, or while work is waiting for the worker', () => {
  const off = project(TOOTHLESS, { stewardship: { enabled: false } })
  off.run(['tick'])
  assert.equal(off.task('AGE').status, 'accepted')
  assert.deepEqual(teeth(off), [])
  assert.equal(Object.hasOwn(off.json(['metrics']), 'teeth'), false)

  // A second ready task that the tick's attempt limit leaves waiting: the slot is not idle.
  const busy = project(TOOTHLESS, { tick: { maxAttempts: 1 } })
  busy.run(['task', 'add', '--id', 'LATER', '--title', 'Another change', '--goal', 'isAdult stays', '--check', 'test -f src/later.txt', '--scope', 'src/**'])
  busy.run(['tick'])
  assert.equal(busy.task('AGE').status, 'accepted')
  assert.equal(busy.task('LATER').status, 'ready')
  assert.deepEqual(teeth(busy), [], 'measuring teeth is for idle time')
})
