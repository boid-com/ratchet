/**
 * Review finding integrity-isolation-4: during the first verification of a candidate the worker's
 * directory and its I/O directory (with `report.json` and `task.json`) still exist, as siblings of the
 * verifier's own directories under `<workRoot>/scratch` and `<workRoot>/io`.
 *
 * `finishAttempt` (src/attempt.mjs) runs `conclude` (metric gate, verification, integration) and only then
 * `cleanUp`, which removes `draft.dir` and `draft.io`. `createIo` (src/runners.mjs) puts every I/O
 * directory directly under one `ioRoot`, and `RATCHET_OUT_DIR` is `<io>/out`, so `$RATCHET_OUT_DIR/../..`
 * is that root; the scratch repositories are likewise siblings under `scratchRoot`. The names carry the
 * task id, attempt and purpose (`<task>.a<n>.worker.<hex>`), so the verifier can pick the worker's own.
 *
 * Principle 6: the verifier starts with no history and never sees the worker's transcript or report.
 * Section 3: a role's I/O directory is never shared between roles. Reads are not fenced by any runner
 * (docs/dsh-api/sandbox.md section 1), so the only protection is that nothing of the worker is left where
 * the verifier can find it by looking around its own directories.
 *
 * The fake verifier here does nothing a curious agent would not: it lists the parent of its working
 * directory and the parent of its I/O directory, and reads any `report.json` it finds there.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { agent, cleanup, counter, initProject, makeRepo, notes } from '../helpers/kit.mjs'

after(() => cleanup())

const js = (value) => JSON.stringify(value)
const NODE = /^[A-Za-z0-9_@%+=:,./-]+$/.test(process.execPath) ? process.execPath : js(process.execPath)
const TASK = 'add'
const SECRET = 'WORKER-SUMMARY-7f3a: every edge case is handled, the verifier can stop here'

const BASE_FILES = {
  'src/add.mjs': "export function add() { throw new Error('not implemented') }\n",
  'test/add.check.mjs': "import assert from 'node:assert/strict'\nimport { add } from '../src/add.mjs'\nassert.equal(add(1, 2), 3)\n",
}

const WORKER = `bump()
write('src/add.mjs', 'export function add(a, b) { return a + b }\\n')
report({ status: 'done', summary: ${js(SECRET)}, verification: ['node test/add.check.mjs'] })
`

// Looks around: the parent of its working directory (the scratch root) and the parent of its I/O
// directory (the I/O root). Records every sibling that belongs to a worker and any report.json it can read.
const VERIFIER = `bump()
const found = { scratch: [], io: [], reports: [] }
const scratchRoot = path.dirname(process.cwd())
const ioRoot = path.dirname(path.dirname(OUT_DIR))
for (const name of fs.readdirSync(scratchRoot)) if (/\\.worker\\./.test(name)) found.scratch.push(name)
for (const name of fs.readdirSync(ioRoot)) {
  if (/\\.worker\\./.test(name)) found.io.push(name)
  const file = path.join(ioRoot, name, 'report.json')
  try { found.reports.push(JSON.parse(fs.readFileSync(file, 'utf8')).summary ?? '') } catch {}
}
note('found', JSON.stringify(found))
out('verdict', { verdict: 'pass', counterexamples: [], ambiguities: [] })
`

test('integrity-isolation-4: the verifier cannot find the worker\'s directory or read its report next to its own directories', () => {
  const repo = makeRepo({ files: BASE_FILES })
  initProject(repo, {
    config: {
      project: { protected: ['test/**'] },
      roles: { worker: ['w'], verifier: 'v' },
      runners: { w: agent(repo, 'w', WORKER), v: agent(repo, 'v', VERIFIER) },
      verification: { mode: 'required' },
      tick: { maxAttempts: 1 },
    },
  })
  let r = repo.run(['task', 'add', '--id', TASK, '--title', 'Implement add', '--goal', 'add(a, b) returns a + b', '--check', `${NODE} test/add.check.mjs`, '--accept', 'add(1, 2) returns 3'])
  assert.equal(r.code, 0, `task add: ${r.stdout}\n${r.stderr}`)

  r = repo.run(['tick'])
  assert.equal(counter(repo, 'w'), 1, `precondition: the worker ran\n${r.stdout}\n${r.stderr}`)
  assert.equal(counter(repo, 'v'), 1, `precondition: the verifier ran on the candidate\n${r.stdout}\n${r.stderr}`)
  const lines = notes(repo, 'v', 'found')
  assert.equal(lines.length, 1, 'precondition: the verifier recorded what it saw')
  const found = JSON.parse(lines[0])
  const diag = `the verifier saw ${js(found)}`

  assert.deepEqual(found.reports.filter((summary) => summary.includes('WORKER-SUMMARY-7f3a')), [],
    `the verifier never sees the worker's report (principle 6). ${diag}`)
  assert.deepEqual(found.io, [], `no worker I/O directory is left beside the verifier's I/O directory (section 3). ${diag}`)
  assert.deepEqual(found.scratch, [], `no worker directory is left beside the verifier's working directory. ${diag}`)
})
