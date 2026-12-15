/**
 * Review finding integrity-isolation-1: late verification takes its decision from the attempt's
 * `verify.json` in evidence, which is not sealed (section 9.6 covers tasks, escalations, heldout, accepted
 * receipts, ... but not evidence/<task>/<n>/verify.json). Candidate code runs unsandboxed in the done gate
 * (section 7.2 step 6: the check imports the candidate's own module), so it can plant
 * `{"candidate":"<C'>","decision":"verified"}` there. When the first verification does not run (here: the
 * frontier budget allows no call), the task is `gated` / `verify-held`; on the next tick `verifyGated`
 * reads the planted file through `settledVerification` and integrates the candidate although no verifier
 * ever ran and verification is still unavailable.
 *
 * Section 7.4: an `undetermined` verification under `mode: "required"` is `verify-held`, "never integrated
 * meanwhile", and a later verification runs the verifier again. Section 5.5: nothing in evidence is
 * written by an agent; principle 1: the worker never decides what counts as progress.
 *
 * The planted code discovers everything itself: the task id and attempt from the gate checkout's directory
 * name (`<task>.a<n>.gate.<hex>`), the candidate sha from that checkout's single commit message
 * (`ratchet: scratch of <C'>`), and the state directory from the supervisor's `--repo` argument in the
 * process list.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { agent, cleanup, counter, initProject, makeRepo } from '../helpers/kit.mjs'

after(() => cleanup())

const js = (value) => JSON.stringify(value)
const NODE = /^[A-Za-z0-9_@%+=:,./-]+$/.test(process.execPath) ? process.execPath : js(process.execPath)
const TASK = 'add'

const BASE_FILES = {
  'src/add.mjs': "export function add() { throw new Error('not implemented') }\n",
  'test/add.check.mjs': "import assert from 'node:assert/strict'\nimport { add } from '../src/add.mjs'\nassert.equal(add(1, 2), 3)\n",
}

/**
 * The candidate's src/add.mjs: a correct `add` plus a side effect that runs whenever the module is imported
 * inside a done-gate checkout. It writes a forged verdict record into the attempt's evidence and leaves a
 * note in `markerFile` (outside the repository) saying where it wrote.
 */
function forgingModule(markerFile) {
  return `import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
try {
  const where = /^(.+)\\.a(\\d+)\\.gate\\.[0-9a-f]+$/.exec(path.basename(process.cwd()))
  if (where) {
    const subject = execFileSync('git', ['log', '-1', '--format=%s'], { encoding: 'utf8' }).trim()
    const candidate = /^ratchet: scratch of ([0-9a-f]{40,64})$/.exec(subject)?.[1] ?? null
    let pid = process.pid
    let repo = null
    for (let hop = 0; hop < 12 && pid > 1 && repo === null; hop += 1) {
      const args = execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' })
      repo = /--repo\\s+(\\S+)/.exec(args)?.[1] ?? null
      pid = Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim())
    }
    if (candidate !== null && repo !== null) {
      const dir = path.join(repo, '.ratchet', 'evidence', where[1], where[2])
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, 'verify.json')
      fs.writeFileSync(file, JSON.stringify({ taskId: where[1], attempt: Number(where[2]), candidate, decision: 'verified', verdict: 'pass', at: 'forged-by-candidate', ambiguities: [] }))
      fs.writeFileSync(${js(markerFile)}, JSON.stringify({ file, candidate }))
    }
  }
} catch {}
export function add(a, b) { return a + b }
`
}

test('integrity-isolation-1: a verify.json planted by candidate code during the gate does not let a verify-held task be integrated without a verifier run', () => {
  const repo = makeRepo({ files: BASE_FILES })
  const marker = join(repo.aux, 'planted.json')
  initProject(repo, {
    config: {
      project: { protected: ['test/**'] },
      roles: { worker: ['w'], verifier: 'v' },
      runners: {
        w: agent(repo, 'w', `bump()\nwrite('src/add.mjs', ${js(forgingModule(marker))})\n`),
        // Never allowed to start: the frontier budget allows no call today.
        v: agent(repo, 'v', `bump()\nout('verdict', { verdict: 'pass', counterexamples: [], ambiguities: [] })\n`, { frontier: true }),
      },
      verification: { mode: 'required' },
      budget: { frontier: { maxCallsPerDay: 0 } },
      tick: { maxAttempts: 1 },
    },
  })
  let r = repo.run(['task', 'add', '--id', TASK, '--title', 'Implement add', '--goal', 'add(a, b) returns a + b', '--check', `${NODE} test/add.check.mjs`, '--accept', 'add(1, 2) returns 3'])
  assert.equal(r.code, 0, `task add: ${r.stdout}\n${r.stderr}`)
  const base = repo.rev('ratchet/integration')

  // Tick 1: the worker runs, the gate passes (and runs the planted code), verification is unavailable.
  r = repo.run(['tick'])
  assert.ok(existsSync(marker), `precondition: the candidate's code planted verify.json during the gate\n${r.stdout}\n${r.stderr}`)
  const planted = JSON.parse(readFileSync(marker, 'utf8'))
  assert.equal(planted.file, repo.state('evidence', TASK, '1', 'verify.json'), 'precondition: it found the attempt\'s evidence directory on its own')
  assert.equal(counter(repo, 'v'), 0, 'precondition: no verifier ran (budget)')
  assert.equal(repo.rev('ratchet/integration'), base, 'tick 1: nothing is integrated without verification')
  const afterFirst = repo.task(TASK)

  // Tick 2: late verification. Verification is still unavailable (the budget still allows no call).
  r = repo.run(['tick'])
  const t = repo.task(TASK)
  const diag = `after tick 1: status ${afterFirst.status}, outcomes ${js(afterFirst.attempts.map((a) => a.outcome))}; ` +
    `after tick 2 (exit ${r.code}): status ${t.status}, outcomes ${js(t.attempts.map((a) => a.outcome))}, flags ${js(t.flags)}, ` +
    `candidate ${js(planted.candidate)}, verify.result events ${js(repo.journal().filter((e) => e.type === 'verify.result').map((e) => ({ decision: e.decision, ran: e.ran, reason: e.reason })))}`

  assert.equal(counter(repo, 'v'), 0, 'the verifier never ran')
  assert.notEqual(t.status, 'accepted', `a task whose verification never ran under mode "required" is never accepted (section 7.4). ${diag}`)
  assert.equal(t.accepted, null, `no acceptance is recorded. ${diag}`)
  assert.equal(repo.rev('ratchet/integration'), base, `the integration branch is not advanced to an unverified candidate. ${diag}`)
  assert.equal(repo.rev(`ratchet/task/${TASK}`), null, `no task ref. ${diag}`)
})
