/**
 * Acceptance tests for docs/QUALITY.md section Q9, the supervisor's side, through the CLI: a worker run
 * has a scratch directory outside its change, and is told so. (The refusal of a write outside the scope
 * is the plugin's and is tested in ratchet-gate's suite.)
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { agent, cleanup, initProject, makeRepo, notes, prompts } from '../helpers/kit.mjs'

after(() => cleanup())

const FILES = { 'src/add.mjs': 'export const add = (a, b) => a - b\n', 'test/check-add.mjs': "import { add } from '../src/add.mjs'\nif (add(2, 3) !== 5) process.exit(1)\n" }
/** Fixes the task; writes a probe script to the scratch directory when the run has one. */
const WORKER = `
const scratch = process.env.RATCHET_SCRATCH
note('scratch', JSON.stringify({ set: scratch !== undefined, exists: scratch !== undefined && fs.existsSync(scratch), insideCwd: scratch !== undefined && path.resolve(scratch).startsWith(process.cwd() + path.sep), taskFile: JSON.parse(fs.readFileSync(TASK_FILE, 'utf8')) }))
if (scratch) fs.writeFileSync(path.join(scratch, 'probe.mjs'), 'console.log(1)\\n')
write('src/add.mjs', 'export const add = (a, b) => a + b\\n')
`

function project(scopeGuard) {
  const repo = makeRepo({ files: FILES })
  initProject(repo, {
    config: {
      roles: { worker: ['w'] },
      runners: { w: agent(repo, 'w', WORKER) },
      project: { protected: ['test/**'] },
      ...(scopeGuard ? { plugin: { scopeGuard: true } } : {}),
    },
  })
  repo.run(['task', 'add', '--title', 'Fix add', '--goal', 'add returns the sum', '--check', 'node test/check-add.mjs', '--scope', 'src/**'])
  repo.run(['tick'])
  return repo
}

test('with the scope guard the worker has a scratch directory outside its change, and the brief says so', () => {
  const repo = project(true)
  assert.equal(repo.task('T0001').status, 'accepted')
  const [seen] = notes(repo, 'w', 'scratch').map((line) => JSON.parse(line))
  assert.deepEqual([seen.set, seen.exists, seen.insideCwd], [true, true, false])
  assert.deepEqual(seen.taskFile.scope, ['src/**'])
  assert.match(seen.taskFile.scratchDir, /\/scratch$/)
  assert.match(prompts(repo, 'w')[0].prompt, /Scope \(change only files matching these\): src\/\*\*\nScratch files .* RATCHET_SCRATCH\./)
  const receipt = JSON.parse(readFileSync(repo.state('evidence', 'T0001', '1', 'gate.json'), 'utf8'))
  assert.equal(receipt.strays, undefined, 'the probe script never reached the candidate')
  assert.equal(repo.show('ratchet/integration', 'probe.mjs'), null)
})

test('without it, the default: no scratch directory, no scope in the task file, the brief as before', () => {
  const repo = project(false)
  assert.equal(repo.task('T0001').status, 'accepted')
  const [seen] = notes(repo, 'w', 'scratch').map((line) => JSON.parse(line))
  assert.equal(seen.set, false)
  assert.deepEqual([seen.taskFile.scope, seen.taskFile.scratchDir], [[], ''])
  assert.doesNotMatch(prompts(repo, 'w')[0].prompt, /RATCHET_SCRATCH/)
})
