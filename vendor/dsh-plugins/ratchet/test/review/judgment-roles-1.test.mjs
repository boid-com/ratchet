/**
 * Review finding judgment-roles-1: a path supplied by a verifier, planner or auditor that the operating
 * system refuses to look up (a segment longer than NAME_MAX, or a whole path longer than PATH_MAX) makes
 * `agentPathProblem` / `writeProbeFiles` throw ENAMETOOLONG out of `fsx.fileType`. Nothing on the way
 * up turns that into an invalid item or an `undetermined` result, so the tick dies as an internal error:
 * the attempt whose candidate passed the done gate is recorded `crashed`, the next tick pays for a new
 * worker run and verifier call, and after three ticks the supervisor halts itself (`crash-loop`).
 *
 * DESIGN.md:
 * - 3 "Agent-supplied paths": every path an agent supplies "MUST be relative, normalized, ...;
 *   otherwise the item fails validation."
 * - 8.3: "If neither parses or the object fails validation, the result is `undetermined`."
 * - 1, principle 3: "unparseable output is `undetermined`".
 * - 7.4 Reproduction: a counterexample whose files cannot be written is a broken probe (`invalid`) or
 *   `undetermined`; neither is a supervisor crash.
 *
 * The unit tests call the real modules; the black-box tests drive the CLI with scripted fake agents.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentPathProblem, readStructured, validateStructured } from '../../src/structured.mjs'
import { agent, cleanup, initProject, makeRepo, prompts } from '../helpers/kit.mjs'

const scratch = []
after(() => {
  cleanup()
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true })
})

function checkout() {
  const dir = mkdtempSync(join(tmpdir(), 'jr1-checkout-'))
  scratch.push(dir)
  return dir
}

/** One segment of 304 bytes: longer than NAME_MAX (255) on macOS and Linux. */
const LONG_SEGMENT = `${'p'.repeat(300)}.mjs`
/** Twelve short segments, 1,451 bytes in all: longer than PATH_MAX on macOS (1024) once joined to a checkout. */
const LONG_PATH = `${Array.from({ length: 12 }, (_, i) => `${String(i).padStart(2, '0')}${'a'.repeat(118)}`).join('/')}.mjs`

// ---------------------------------------------------------------------------------------------------
// Unit level: validation must never throw for an agent-supplied path.
// ---------------------------------------------------------------------------------------------------

test('agentPathProblem returns a reason (does not throw) for a segment longer than NAME_MAX', () => {
  let why
  assert.doesNotThrow(() => {
    why = agentPathProblem(LONG_SEGMENT, { checkout: checkout() })
  }, 'agentPathProblem threw instead of returning a problem string')
  assert.equal(typeof why, 'string', 'a path the checkout cannot look up must fail validation (section 3)')
})

/**
 * A validated object either is `ok: false` (undetermined, section 8.3) or carries the offending item with
 * `valid: false` (section 3). It must never throw.
 */
function assertRejectedNotThrown(name, raw, pick, options = {}) {
  let checked
  assert.doesNotThrow(() => {
    checked = validateStructured(name, raw, { checkout: checkout(), ...options })
  }, `validateStructured('${name}') threw instead of marking the item invalid`)
  if (checked.ok) assert.equal(pick(checked.value).valid, false, `the ${name} item with the unusable path must fail validation`)
}

test('a verdict counterexample whose files key is longer than NAME_MAX fails validation instead of throwing', () => {
  const raw = { verdict: 'fail', counterexamples: [{ acceptance: 0, cmd: 'node p.mjs', timeoutSec: 30, files: { [LONG_SEGMENT]: 'process.exit(1)\n' } }] }
  assertRejectedNotThrown('verdict', raw, (value) => value.counterexamples[0], { acceptanceCount: 1 })
})

test('a plan contractFiles entry longer than NAME_MAX fails validation instead of throwing', () => {
  const raw = { tasks: [{ title: 't', goal: 'g', acceptance: ['a'], check: { cmd: 'node --test' }, contractFiles: [`test/${LONG_SEGMENT}`] }] }
  assertRejectedNotThrown('plan', raw, (value) => value.tasks[0])
})

test('an audit file evidence path longer than NAME_MAX fails validation instead of throwing', () => {
  const raw = { verdict: 'continue', findings: [{ severity: 'minor', claim: 'c', evidence: [{ type: 'file', path: LONG_SEGMENT }] }] }
  assertRejectedNotThrown('audit', raw, (value) => value.findings[0].evidence[0])
})

test('readStructured answers (ok or undetermined) for a verdict file with an over-long path; it does not throw', () => {
  const outDir = checkout()
  const finalText = `\`\`\`json\n${JSON.stringify({ verdict: 'fail', counterexamples: [{ acceptance: 0, cmd: 'x', timeoutSec: 5, files: { [LONG_SEGMENT]: '' } }] })}\n\`\`\``
  let read
  assert.doesNotThrow(() => {
    read = readStructured({ name: 'verdict', outDir, finalText, checkout: checkout(), acceptanceCount: 1 })
  }, 'readStructured threw; section 8.3 makes invalid output undetermined')
  assert.ok(read.state === 'undetermined' || read.value.counterexamples[0].valid === false)
})

// ---------------------------------------------------------------------------------------------------
// Black box: the whole supervisor.
// ---------------------------------------------------------------------------------------------------

const FIX = "write('src/fix.txt', 'fixed\\n')"

/** The verifier's answer: verdict fail with one counterexample whose only file has the given path. */
function verdictWith(path) {
  return `out('verdict', { verdict: 'fail', counterexamples: [{ title: 'probe', acceptance: 0, cmd: 'node p.mjs', timeoutSec: 30, files: { ${JSON.stringify(path)}: 'console.log("RATCHET-VIOLATION: x"); process.exit(1)\\n' } }] })`
}

function project(verifierBody) {
  const repo = makeRepo({ files: { 'test/keep.txt': 'kept\n', 'src/fix.txt': 'broken\n' } })
  initProject(repo, {
    config: {
      project: { protected: ['test/**'] },
      roles: { worker: ['w'], verifier: 'v' },
      runners: { w: agent(repo, 'w', FIX), v: agent(repo, 'v', verifierBody) },
      verification: { mode: 'required', onUnreproduced: 'flag' },
      tick: { maxAttempts: 1 },
    },
  })
  const r = repo.run(['task', 'add', '--id', 'fix', '--title', 'fix', '--goal', 'src/fix.txt reads fixed', '--check', 'grep -qx fixed src/fix.txt', '--accept', 'src/fix.txt reads fixed'])
  assert.equal(r.code, 0, `task add: ${r.stderr}`)
  return repo
}

function snapshot(repo, codes) {
  const task = repo.task('fix')
  const state = repo.readState('state.json')
  return JSON.stringify({
    tickExitCodes: codes,
    status: task.status,
    flags: task.flags,
    attempts: task.attempts.map((a) => ({ n: a.n, outcome: a.outcome, cause: a.cause })),
    consecutiveCrashes: state.consecutiveCrashes,
    halted: existsSync(repo.state('HALT')),
    workerRuns: prompts(repo, 'w').length,
    verifierRuns: prompts(repo, 'v').length,
    tickErrors: repo.journal().filter((e) => e.type === 'tick.error').map((e) => `${e.step}: ${e.message}`),
    escalations: repo.escalations().map((e) => e.kind),
  }, null, 1)
}

function assertNoCrash(repo, codes) {
  const why = snapshot(repo, codes)
  assert.ok(codes.every((code) => code === 0), `no tick exits 1 (internal error) because of a verifier-supplied path\n${why}`)
  assert.equal(repo.journal().filter((e) => e.type === 'tick.error').length, 0, `no tick.error\n${why}`)
  const task = repo.task('fix')
  assert.ok(!task.attempts.some((a) => a.outcome === 'crashed'), `the gated-passing attempt is not recorded crashed\n${why}`)
  assert.ok(!existsSync(repo.state('HALT')), `the supervisor did not halt itself in a crash loop\n${why}`)
  assert.equal(prompts(repo, 'w').length, 1, `the candidate that passed the done gate is not thrown away and re-bought from the worker\n${why}`)
  assert.ok(['accepted', 'gated', 'blocked'].includes(task.status), `the task is decided by verification (objection, held or disputed), not by a crash\n${why}`)
}

function ticks(repo, n) {
  const codes = []
  for (let i = 0; i < n; i += 1) {
    codes.push(repo.run(['tick']).code)
    if (existsSync(repo.state('HALT'))) break
  }
  return codes
}

test('black box: a counterexample file name longer than NAME_MAX does not crash the tick or halt the loop', () => {
  const repo = project(verdictWith(LONG_SEGMENT))
  assertNoCrash(repo, ticks(repo, 3))
})

test('black box: a counterexample path longer than PATH_MAX (short segments) does not crash the tick or halt the loop', () => {
  const repo = project(verdictWith(LONG_PATH))
  assertNoCrash(repo, ticks(repo, 3))
})

test('black box: a gated task whose late verifier returns an over-long path does not crash tick step 11', () => {
  // First verifier call: no verdict at all (undetermined -> verify-held, task gated). Later calls: the long path.
  const body = `const n = bump('verifier')\nif (n === 1) { say('no verdict'); done() }\n${verdictWith(LONG_SEGMENT)}`
  const repo = project(body)
  const first = repo.run(['tick'])
  assert.equal(first.code, 0, `tick 1: ${first.stderr}`)
  assert.equal(repo.task('fix').status, 'gated', `precondition: the task is gated after tick 1\n${snapshot(repo, [first.code])}`)
  const codes = [first.code, ...ticks(repo, 2)]
  const why = snapshot(repo, codes)
  assert.ok(codes.every((code) => code === 0), `late verification of a gated task must not crash at step verify\n${why}`)
  assert.equal(repo.journal().filter((e) => e.type === 'tick.error').length, 0, `no tick.error\n${why}`)
  assert.ok(!existsSync(repo.state('HALT')), why)
})
