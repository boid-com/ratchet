// FLOW.md F6.3: the follow-up of a reviewer's observation carries its parent's check, which already passes, and no
// hidden check: nothing a command runs proves the observation. Re-admission must not close it as `satisfied`: a
// worker gets it, and the review judges it.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { agent, cleanup, counter, initProject, makeRepo, prompts } from '../helpers/kit.mjs'

after(() => cleanup())

const js = JSON.stringify
const NODE = js(process.execPath)
const FILES = {
  'src/mask.mjs': "export function mask() { throw new Error('not implemented') }\n",
  'test/mask.check.mjs': "import assert from 'node:assert/strict'\nimport { mask } from '../src/mask.mjs'\nassert.equal(mask('ab'), '**')\n",
}
const CHECK = `${NODE} test/mask.check.mjs`
const GOOD = "export function mask(s) { return '*'.repeat(s.length) }\n"
const FAST = "export function mask(s) { return s.replace(/[\\s\\S]/g, '*') }\n"
const SLOW = {
  title: 'Masking is slow',
  statement: 'Masking 128 KB of dashes takes almost a second; the owner waits for it on every page.',
  severity: 'high',
  evidence: { kind: 'measurement', cmd: 'node bench.mjs', timeoutSec: 30, files: { 'bench.mjs': "console.log('RATCHET-MEASURE: 900 ms')\n" }, limit: 500, worse: 'above', unit: 'ms' },
}
const pass = (extra = {}) => ({ verdict: 'pass', counterexamples: [], ambiguities: [], ...extra })
const workerOf = (implementations) => `const n = bump()\nwrite('src/mask.mjs', (${js(implementations)})[Math.min(n, ${implementations.length}) - 1])`
const reviewerOf = (verdicts) => `const n = bump()\nout('verdict', (${js(verdicts)})[Math.min(n, ${verdicts.length}) - 1])`

test('an observation\'s follow-up goes to a worker and its review; re-admission never closes it as satisfied', () => {
  const repo = makeRepo({ files: FILES })
  initProject(repo, {
    config: {
      roles: { worker: ['w'], verifier: 'v' },
      runners: { w: agent(repo, 'w', workerOf([GOOD, FAST])), v: agent(repo, 'v', reviewerOf([pass({ observations: [SLOW] }), pass()]), { frontier: true }) },
      project: { protected: ['test/**'] },
      verification: { mode: 'required', maxRounds: 2, observations: 'block-on-high', lateFindings: 'defer', deferFromRound: 1 },
      attempts: { retryFrom: 'previous' },
      budget: { frontier: { maxCallsPerDay: 100, maxUsdPerDay: 100 } },
      tick: { maxAttempts: 6 },
    },
  })
  const added = repo.run(['task', 'add', '--id', 'MASK', '--title', 'Implement mask', '--goal', 'mask(s) returns a string of asterisks as long as s', '--check', CHECK,
    '--accept', "mask('ab') returns '**'", '--accept', 'mask keeps the length of its input', '--scope', 'src/**'])
  assert.equal(added.code, 0, added.stdout + added.stderr)

  for (let i = 0; i < 3; i += 1) {
    const r = repo.run(['tick'])
    assert.equal(r.code, 0, r.stdout + r.stderr)
  }
  assert.equal(repo.task('MASK').status, 'accepted')
  const followUp = repo.tasks().find((task) => task.origin === 'verifier')
  assert.ok(followUp, 'the observation became a follow-up')
  assert.equal(followUp.finding?.kind, 'observation')
  const readmit = JSON.parse(readFileSync(repo.state('evidence', followUp.id, '1', 'readmit.json'), 'utf8'))
  assert.equal(readmit.result, 'proceed', 'its check passes already, but the observation is what it must answer')
  assert.ok(prompts(repo, 'w').some((entry) => entry.task === followUp.id), 'a worker ran for the follow-up')
  assert.equal(counter(repo, 'v'), 2, 'and a reviewer judged its work')
  assert.equal(repo.task(followUp.id).status, 'accepted', JSON.stringify(repo.task(followUp.id).attempts.map((attempt) => attempt.outcome)))
})
