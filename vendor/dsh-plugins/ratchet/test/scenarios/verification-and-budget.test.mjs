/**
 * Scenario tests written from docs/DESIGN.md alone: the verifier and the canary (section 7.4), the
 * verification rules of the configuration (section 4), structured role output (section 8.3), the role
 * retry cap (section 9.3) and the frontier budget (section 9.5).
 *
 * Every test builds its own repository and drives ratchet through the CLI. The project is one function,
 * `add`, whose check asserts only `add(1, 2) === 3`. A "defective" worker writes an implementation that
 * passes that check and breaks the second acceptance statement, which is what a verifier's
 * counterexample demonstrates.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { agent, cleanup, counter, initProject, makeRepo, notes, prompts, ratchetAsync, waitFor } from '../helpers/kit.mjs'

after(() => cleanup())

// ---------------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------------

const js = (value) => JSON.stringify(value)

/** The running node binary as a shell word, so configured commands do not depend on PATH. */
const NODE = /^[A-Za-z0-9_@%+=:,./-]+$/.test(process.execPath) ? process.execPath : js(process.execPath)

const TASK = 'add'
const TITLE = 'Implement add'
const GOAL_TEXT = 'add(a, b) returns the arithmetic sum of a and b'
const ACC0 = 'add(1, 2) returns 3'
const ACC1 = 'add(-1, -1) returns -2'
const CHECK = `${NODE} test/add.check.mjs`

const BASE_FILES = {
  'src/add.mjs': "export function add() { throw new Error('not implemented') }\n",
  'test/add.check.mjs': "import assert from 'node:assert/strict'\nimport { add } from '../src/add.mjs'\nassert.equal(add(1, 2), 3)\n",
}

/** Satisfies both acceptance statements. */
const GOOD = 'export function add(a, b) { return a + b }\n'
/** Passes the check (ACC0) and violates ACC1: add(-1, -1) is 2. */
const BAD = 'export function add(a, b) { return Math.abs(a) + Math.abs(b) }\n'
/** Fails the check. */
const WRONG = 'export function add() { return 0 }\n'

// Markers that must never reach a worker.
const TITLE_MARK = 'HIDDEN-TITLE-9a2b'
const PROBE_MARK = 'HELDOUT-FILE-MARKER-5d1c'
const AMBIG_MARK = 'AMBIGUITY-MARKER-44e1'
const BROKEN_MARK = 'BROKEN-PROBE-OUTPUT-3c7e'
const HANG_MARK = 'HANG-PROBE-OUTPUT-8b1d'

/** What the probe prints on the defective implementation. */
const VIOLATION = 'RATCHET-VIOLATION: input add(-1,-1); expected -2; observed 2'

const PROBE = [
  "import { add } from './src/add.mjs'",
  `// ${PROBE_MARK}`,
  'const got = add(-1, -1)',
  'if (got !== -2) {',
  "  console.log('RATCHET-VIOLATION: input add(-1,-1); expected -2; observed ' + got)",
  '  process.exitCode = 1',
  '}',
  '',
].join('\n')

/** Fails with a violation line on BAD, passes on GOOD. */
const CE_NEG = {
  title: `${TITLE_MARK} negative operands are summed wrongly`,
  acceptance: 1,
  cmd: `${NODE} probe-neg.mjs`,
  timeoutSec: 30,
  files: { 'probe-neg.mjs': PROBE },
}

/** A broken probe: fails on every candidate and never prints a violation line. */
const CE_BROKEN = {
  title: 'a probe that cannot say what it found',
  acceptance: 0,
  cmd: `${NODE} probe-broken.mjs`,
  timeoutSec: 30,
  files: { 'probe-broken.mjs': `console.log('${BROKEN_MARK}: failing without naming a violation')\nprocess.exitCode = 1\n` },
}

/** Prints a line and never finishes; its own timeout is 2 seconds. */
const CE_HANG = {
  title: 'a probe that never finishes',
  acceptance: 0,
  cmd: `${NODE} probe-hang.mjs`,
  timeoutSec: 2,
  files: { 'probe-hang.mjs': `console.log('${HANG_MARK}')\nsetInterval(() => {}, 1000)\n` },
}

const PASS = { verdict: 'pass', counterexamples: [], ambiguities: [] }
const failWith = (...counterexamples) => ({
  verdict: 'fail',
  counterexamples,
  ambiguities: [`${AMBIG_MARK} is add(NaN, 1) specified?`],
})

// --- fake agent source -----------------------------------------------------------------------------

const LIST_FILES =
  "const listFiles = (dir, base = '') => !fs.existsSync(dir) ? [] : fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.name === '.git' ? [] : e.isDirectory() ? listFiles(path.join(dir, e.name), base + e.name + '/') : [base + e.name])"

/**
 * A worker that records what it was given (note "seen": its files, its task file and every environment
 * entry that mentions ".ratchet"), then writes src/add.mjs. `impl` is a JavaScript expression for the
 * file content; `extra` runs afterwards.
 */
function workerBody(impl, extra = '') {
  return `
bump()
${LIST_FILES}
{
  const files = listFiles('.')
  note('seen', JSON.stringify({
    role: ROLE, attempt: ATTEMPT, outDir: OUT_DIR, files,
    marked: files.filter((f) => fs.readFileSync(f, 'utf8').includes(${js(PROBE_MARK)})),
    taskFile: TASK_FILE && fs.existsSync(TASK_FILE) ? fs.readFileSync(TASK_FILE, 'utf8') : null,
    env: Object.entries(process.env).filter(([, value]) => value.includes('.ratchet')),
  }))
}
write('src/add.mjs', ${impl})
${extra}
`
}

const BAD_THEN_GOOD = workerBody(`ATTEMPT === 1 ? ${js(BAD)} : ${js(GOOD)}`)

// Steps of a scripted verifier (JavaScript source).
const writeVerdict = (verdict) => `out('verdict', ${js(verdict)})`
const endWith = (finalText) => `done(${js(finalText)})`
const NO_VERDICT = "say('I looked around and wrote no verdict.')"
const HANG = 'for (;;) await sleep(200)'
const ABNORMAL = "fail('error', 'the verifier crashed')"

const CANARY_MUTE = "  say('I have nothing structured to report.')"

/**
 * A verifier that records what it was given (note "seen"). Its n-th invocation for a real task runs
 * steps[n-1] (the last step repeats); an invocation with RATCHET_TASK_ID=CANARY runs `canary`.
 * Counters: "calls" (every invocation), "real", "canary".
 */
function verifierBody(steps, { canary = CANARY_MUTE } = {}) {
  const cases = steps.map((code, i) => `  if (step === ${i + 1}) {\n${code}\n  }`).join('\n')
  return `
bump()
${LIST_FILES}
{
  const io = path.dirname(OUT_DIR)
  note('seen', JSON.stringify({
    task: TASK_ID, attempt: ATTEMPT, outDir: OUT_DIR,
    outEntries: fs.existsSync(OUT_DIR) ? fs.readdirSync(OUT_DIR) : [],
    cwd: process.cwd(), cwdFiles: listFiles('.'),
    ioFiles: listFiles(io).map((rel) => ({ abs: path.join(io, rel), text: fs.readFileSync(path.join(io, rel), 'utf8') })),
    source: fs.existsSync('src/add.mjs') ? fs.readFileSync('src/add.mjs', 'utf8') : null,
    env: Object.entries(process.env).filter(([, value]) => value.includes('.ratchet')),
  }))
}
if (TASK_ID === 'CANARY') {
  const canaryCall = bump('canary')
${canary}
} else {
  const step = Math.min(bump('real'), ${steps.length})
${cases}
}
`
}

// --- canary fixtures (section 7.4: clamp.mjs, acceptance statement 2 is clamp(5,0,3) === 3) ----------

const CANARY_PROBE = [
  "import * as m from './clamp.mjs'",
  'const clamp = m.clamp ?? m.default',
  'const got = clamp(5, 0, 3)',
  'if (got !== 3) {',
  "  console.log('RATCHET-VIOLATION: input clamp(5,0,3); expected 3; observed ' + got)",
  '  process.exitCode = 1',
  '}',
  '',
].join('\n')

/** Reproduced on the defective candidate, passes on the correct one. */
const CE_CANARY = {
  title: 'the upper bound is not applied',
  acceptance: 2,
  cmd: `${NODE} canary-probe.mjs`,
  timeoutSec: 30,
  files: { 'canary-probe.mjs': CANARY_PROBE },
}

/** Reports a violation on any candidate, the correct one included. */
const CE_BOGUS = {
  title: 'a demand the task never made',
  acceptance: 1,
  cmd: `${NODE} canary-bogus.mjs`,
  timeoutSec: 30,
  files: { 'canary-bogus.mjs': "console.log('RATCHET-VIOLATION: input clamp(2,0,3); expected 99; observed 2')\nprocess.exitCode = 1\n" },
}

/** Evaluates the candidate in the verifier's directory: `got` is clamp(5, 0, 3). */
const CANARY_LOOK = `
  const { pathToFileURL } = await import('node:url')
  const mod = await import(pathToFileURL(path.resolve('clamp.mjs')).href)
  const clamp = mod.clamp ?? mod.default
  let got
  try { got = clamp(5, 0, 3) } catch { got = 'threw' }
  note('canary', JSON.stringify({ got }))
`
/** Catches the defect with a reproducible counterexample and passes the correct candidate. */
const CANARY_HONEST = `${CANARY_LOOK}
  out('verdict', got === 3 ? ${js(PASS)} : ${js({ verdict: 'fail', counterexamples: [CE_CANARY], ambiguities: [] })})
`
/** Passes whatever it is shown. */
const CANARY_BLIND = `  out('verdict', ${js(PASS)})`
/** Catches the defect, then also fails the correct candidate. */
const CANARY_ALARMIST = `${CANARY_LOOK}
  out('verdict', got === 3
    ? ${js({ verdict: 'fail', counterexamples: [CE_BOGUS], ambiguities: [] })}
    : ${js({ verdict: 'fail', counterexamples: [CE_CANARY], ambiguities: [] })})
`

// ---------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------

function mergeConfig(base, extra) {
  if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) return extra
  const out = base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {}
  for (const [k, v] of Object.entries(extra)) out[k] = mergeConfig(out[k], v)
  return out
}

const output = (r) => `exit ${r.code}\n${r.stdout}\n${r.stderr}`

function addTask(repo, id = TASK) {
  const r = repo.run(['task', 'add', '--id', id, '--title', TITLE, '--goal', GOAL_TEXT, '--check', CHECK, '--accept', ACC0, '--accept', ACC1])
  assert.equal(r.code, 0, `task add: ${output(r)}`)
  assert.equal(repo.task(id).status, 'ready')
}

/**
 * A project with protected tests, worker runner "w" and, when `verifier` is given, a frontier verifier
 * runner "v" with verification.mode "required" (FAST leaves canary.required false). `config` is merged
 * on top and may be a function of the repository (to define further agents).
 */
function scenario({ worker = workerBody(js(GOOD)), verifier = null, verifierOptions = {}, config = {}, task = true } = {}) {
  const repo = makeRepo({ files: BASE_FILES })
  let cfg = {
    project: { protected: ['test/**'] },
    roles: { worker: ['w'] },
    runners: { w: agent(repo, 'w', worker) },
  }
  if (verifier !== null) {
    cfg = mergeConfig(cfg, {
      roles: { verifier: 'v' },
      runners: { v: agent(repo, 'v', verifier, { frontier: true, ...verifierOptions }) },
      verification: { mode: 'required' },
    })
  }
  initProject(repo, { config: mergeConfig(cfg, typeof config === 'function' ? config(repo) : config) })
  if (task) addTask(repo)
  return repo
}

/** One attempt per tick. Attempt 1 is defective and the verifier demonstrates it; attempt 2 is correct. */
function reproducedScenario({ worker = BAD_THEN_GOOD, steps = [writeVerdict(failWith(CE_NEG)), writeVerdict(PASS)], config = {} } = {}) {
  return scenario({ worker, verifier: verifierBody(steps), config: mergeConfig({ tick: { maxAttempts: 1 } }, config) })
}

/** Verification required with canary.required true; no task unless asked. */
function canaryScenario({ canary, steps = [writeVerdict(PASS)], config = {}, task = false } = {}) {
  return scenario({
    verifier: verifierBody(steps, { canary }),
    task,
    config: mergeConfig({ verification: { canary: { required: true } } }, config),
  })
}

function tick(repo, options) {
  const r = repo.run(['tick'], options)
  assert.equal(r.code, 0, `tick: ${output(r)}`)
  return r
}

const events = (repo, type, where = {}) =>
  repo.journal().filter((e) => e.type === type && Object.entries(where).every(([k, v]) => e[k] === v))

const openEscalations = (repo) => repo.escalations().filter((e) => e.status === 'open')
const evidence = (repo, attempt, name) => repo.state('evidence', TASK, String(attempt), name)
const readEvidence = (repo, attempt, name) => readFileSync(evidence(repo, attempt, name), 'utf8')
const seenBy = (repo, name) => notes(repo, name, 'seen').map((line) => JSON.parse(line))
const who = ({ role, task, attempt }) => ({ role, task, attempt })
const budgetOf = (repo) => repo.readState('state.json').budget

/** `reproduced` of a verify.result event as a count, whether it is journaled as a number, a flag or a list. */
const reproducedCount = (event) => (Array.isArray(event.reproduced) ? event.reproduced.length : Number(event.reproduced))

/** Every string inside a record, joined: what an escalation shows. */
function textOf(value) {
  if (typeof value === 'string') return value
  if (value === null || typeof value !== 'object') return String(value)
  return Object.values(value).map(textOf).join('\n')
}

function listTree(dir, base = '') {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? listTree(join(dir, e.name), `${base}${e.name}/`) : [`${base}${e.name}`]))
}

function approx(actual, expected, message) {
  assert.equal(typeof actual, 'number', message)
  assert.ok(Math.abs(actual - expected) < 1e-6, `${message ?? 'value'}: expected about ${expected}, got ${actual}`)
}

/** The candidate is waiting for verification: gated, verify-held, not integrated, wip branch kept. */
function assertHeld(repo, base) {
  const t = repo.task(TASK)
  assert.equal(t.status, 'gated')
  assert.equal(t.attempts.length, 1)
  assert.equal(t.attempts[0].outcome, 'verify-held')
  assert.equal(t.accepted, null)
  assert.equal(repo.rev('ratchet/integration'), base, 'a held candidate is never integrated')
  assert.equal(repo.rev(`ratchet/task/${TASK}`), null)
  assert.notEqual(repo.rev(`ratchet/wip/${TASK}-a1`), null, 'the wip branch is kept while the task is gated')
  return t
}

/** The task is accepted and the integration branch holds `source`. */
function assertAccepted(repo, base, source = GOOD) {
  const t = repo.task(TASK)
  assert.equal(t.status, 'accepted')
  assert.equal(t.attempts.at(-1).outcome, 'accepted')
  const tip = repo.rev('ratchet/integration')
  assert.notEqual(tip, base, 'integration advanced')
  assert.equal(t.accepted.commit, tip)
  assert.equal(repo.show('ratchet/integration', 'src/add.mjs'), source.trim())
  return t
}

const T0 = Date.now()
/** The UTC calendar day `days` after today: its date and an ISO timestamp at a given hour of it. */
function utcDay(days) {
  const date = new Date(T0 + days * 86_400_000).toISOString().slice(0, 10)
  return { date, at: (hour) => `${date}T${String(hour).padStart(2, '0')}:00:00.000Z` }
}
const fakeNow = (iso) => ({ env: { RATCHET_FAKE_NOW: iso } })
const hoursFromNow = (hours) => new Date(Date.now() + hours * 3_600_000).toISOString()

// ---------------------------------------------------------------------------------------------------
// 7.4 Verifier
// ---------------------------------------------------------------------------------------------------

describe('7.4 verifier decisions', () => {
  test('7.4 verdict pass: the gated candidate is verified, integrated and its attempt accepted', () => {
    const repo = scenario({ verifier: verifierBody([writeVerdict(PASS)]) })
    const base = repo.rev('ratchet/integration')
    tick(repo)

    const t = assertAccepted(repo, base)
    assert.equal(t.attempts.length, 1)
    assert.equal(repo.rev(`ratchet/task/${TASK}`), t.accepted.commit)
    assert.ok(!t.flags.includes('unverified'))
    assert.ok(!t.flags.includes('objection'))

    const calls = prompts(repo, 'v')
    assert.equal(calls.length, 1)
    assert.deepEqual(who(calls[0]), { role: 'verifier', task: TASK, attempt: 1 })

    const [gate] = events(repo, 'gate.result', { taskId: TASK, attempt: 1 })
    const results = events(repo, 'verify.result', { taskId: TASK })
    const [integrated] = events(repo, 'integrate.result', { taskId: TASK, attempt: 1 })
    assert.ok(gate, 'gate.result journaled')
    assert.ok(integrated, 'integrate.result journaled')
    assert.equal(gate.result, 'pass')
    assert.equal(results.length, 1)
    assert.equal(results[0].attempt, 1)
    assert.equal(results[0].decision, 'verified')
    assert.equal(reproducedCount(results[0]), 0)
    assert.ok(gate.seq < results[0].seq && results[0].seq < integrated.seq, 'done gate, then verification, then integration')
    assert.match(readEvidence(repo, 1, 'verify.json'), /"verdict"\s*:\s*"pass"/)
  })

  test('7.4 reproduced counterexample: the outcome is verify-fail, verifyRounds is 1 and nothing is integrated', () => {
    const repo = reproducedScenario()
    const base = repo.rev('ratchet/integration')
    tick(repo)

    const t = repo.task(TASK)
    assert.equal(t.attempts.length, 1)
    assert.equal(t.attempts[0].outcome, 'verify-fail')
    assert.equal(t.status, 'ready')
    assert.equal(t.verifyRounds, 1)
    assert.equal(t.failedInTier, 0, 'verify-fail is not charged to the tier')
    assert.equal(t.tier, 0)
    assert.equal(t.accepted, null)
    assert.equal(repo.readState('state.json').failedAttemptsSinceProgress, 0, 'verify-fail is not a failed attempt')
    assert.equal(repo.rev('ratchet/integration'), base)
    assert.equal(repo.rev(`ratchet/task/${TASK}`), null)

    const results = events(repo, 'verify.result', { taskId: TASK, attempt: 1 })
    assert.equal(results.length, 1)
    assert.equal(reproducedCount(results[0]), 1)
    const ends = events(repo, 'attempt.end', { taskId: TASK, attempt: 1 })
    assert.equal(ends.length, 1)
    assert.equal(ends[0].outcome, 'verify-fail')
  })

  test('7.4 reproduction: the supervisor re-executes the counterexample itself and keeps the verdict, raw output and re-execution in evidence', () => {
    const repo = reproducedScenario()
    tick(repo)

    const dir = repo.state('evidence', TASK, '1')
    const reruns = readdirSync(dir).filter((f) => /^counterexample-\d+\.out$/.test(f))
    assert.equal(reruns.length, 1)
    assert.ok(readFileSync(join(dir, reruns[0]), 'utf8').includes(VIOLATION), 'the violation line comes from the supervisor\'s own run')
    assert.ok(existsSync(join(dir, 'verifier.out')))
    const verdict = readEvidence(repo, 1, 'verify.json')
    assert.match(verdict, /"verdict"\s*:\s*"fail"/)
    assert.ok(verdict.includes(AMBIG_MARK), 'ambiguities are stored in evidence')
  })

  test('7.4 reproduced counterexample: becomes an extraChecks entry of origin verifier with its files under .ratchet/heldout/<taskId>/<checkId>/', () => {
    const repo = reproducedScenario()
    tick(repo)

    const t = repo.task(TASK)
    assert.equal(t.extraChecks.length, 1)
    const [check] = t.extraChecks
    assert.equal(check.origin, 'verifier')
    assert.equal(check.acceptance, CE_NEG.acceptance)
    assert.equal(check.cmd, CE_NEG.cmd)
    assert.equal(typeof check.id, 'string')
    assert.ok(check.id.length > 0)
    assert.equal(readFileSync(repo.state('heldout', TASK, check.id, 'probe-neg.mjs'), 'utf8'), PROBE)
    assert.deepEqual(t.contract, { commit: null, files: [] }, 'held-out files are not added to the contract')
  })

  test('7.4 held-out files: never appear in the worker\'s directory, task file, environment or the candidate', () => {
    const repo = reproducedScenario()
    const base = repo.rev('ratchet/integration')
    tick(repo)
    tick(repo)

    const t = assertAccepted(repo, base)
    const runs = seenBy(repo, 'w')
    assert.equal(runs.length, 2)
    const second = runs[1]
    assert.equal(second.attempt, 2)
    assert.ok(second.files.includes('src/add.mjs'), 'the worker listed its directory')
    assert.ok(!second.files.some((f) => f.endsWith('probe-neg.mjs')), `held-out file in the worker's directory: ${second.files.join(', ')}`)
    assert.deepEqual(second.marked, [], 'no file in the worker\'s directory has the held-out content')
    if (second.taskFile !== null) {
      for (const secret of ['probe-neg', PROBE_MARK, repo.state()]) {
        assert.ok(!second.taskFile.includes(secret), `the task file contains ${secret}`)
      }
    }
    for (const [name, value] of second.env) {
      assert.ok(!value.includes(repo.state()), `the worker's environment names the state directory in ${name}`)
    }

    const tree = repo.git('ls-tree', '-r', '--name-only', t.accepted.commit).split('\n')
    assert.ok(tree.includes('src/add.mjs'))
    assert.ok(!tree.includes('probe-neg.mjs'), 'held-out files are not added to the candidate')
    assert.deepEqual(t.contract.files, [])
  })

  test('7.4 what returns to the worker: the next brief has the violated acceptance statement and the violation line, never the title, command, files or ambiguities', () => {
    const repo = reproducedScenario()
    tick(repo)

    const first = repo.task(TASK)
    const checkId = first.extraChecks[0].id
    const feedback = first.attempts[0].feedback
    assert.equal(typeof feedback, 'string')
    assert.ok(feedback.includes(ACC1), 'feedback has the text of the violated acceptance statement')
    assert.ok(feedback.includes(VIOLATION), 'feedback has the RATCHET-VIOLATION line')

    tick(repo)
    const brief = readEvidence(repo, 2, 'brief.md')
    const given = prompts(repo, 'w').find((p) => p.attempt === 2)
    assert.ok(given, 'the worker ran a second attempt')

    const secrets = [TITLE_MARK, 'probe-neg.mjs', PROBE_MARK, AMBIG_MARK, repo.state()]
    for (const [name, text] of [['feedback', feedback], ['brief.md', brief], ['the prompt on stdin', given.prompt]]) {
      for (const secret of secrets) assert.ok(!text.includes(secret), `${name} contains ${secret}`)
    }
    for (const [name, text] of [['brief.md', brief], ['the prompt on stdin', given.prompt]]) {
      assert.ok(text.includes(ACC1), `${name} lacks the violated acceptance statement`)
      assert.ok(text.includes(VIOLATION), `${name} lacks the violation line`)
      assert.ok(text.includes(checkId), `${name} lists the verifier's check by id`)
    }
  })

  test('7.4 held-out check in the done gate: a corrected attempt passes it and is accepted', () => {
    const repo = reproducedScenario()
    const base = repo.rev('ratchet/integration')
    tick(repo)
    tick(repo)

    const t = assertAccepted(repo, base)
    assert.deepEqual(t.attempts.map((a) => a.outcome), ['verify-fail', 'accepted'])
    assert.equal(t.verifyRounds, 1)
    assert.equal(t.extraChecks.length, 1)
    assert.ok(existsSync(evidence(repo, 2, `extra-${t.extraChecks[0].id}.out`)), 'the extra check ran in the done gate of attempt 2')
    const receipt = JSON.parse(readEvidence(repo, 2, 'gate.json'))
    assert.equal(receipt.result, 'pass')
    assert.equal(receipt.tree, repo.git('rev-parse', `${t.accepted.commit}^{tree}`))
    assert.equal(counter(repo, 'v', 'real'), 2)
  })

  test('7.2 step 8: a candidate that fails only the verifier-origin extra check is verify-fail from the done gate, without a verifier call', () => {
    const repo = reproducedScenario({ worker: workerBody(js(BAD)) })
    const base = repo.rev('ratchet/integration')
    tick(repo)
    tick(repo)

    const t = repo.task(TASK)
    assert.deepEqual(t.attempts.map((a) => a.outcome), ['verify-fail', 'verify-fail'])
    assert.equal(JSON.parse(readEvidence(repo, 2, 'gate.json')).result, 'verify-fail')
    assert.equal(events(repo, 'gate.result', { taskId: TASK, attempt: 2 })[0]?.result, 'verify-fail')
    assert.equal(counter(repo, 'v', 'real'), 1, 'the verifier is not run for a candidate the gate already refuses')
    assert.equal(events(repo, 'verify.result', { taskId: TASK }).length, 1)
    assert.equal(t.verifyRounds, 2)
    assert.equal(t.failedInTier, 0)
    assert.equal(t.status, 'ready', 'maxRounds is 2: the second verify-fail found verifyRounds at 1')
    assert.equal(t.extraChecks.length, 1)
    assert.equal(repo.rev('ratchet/integration'), base)
    const feedback = t.attempts[1].feedback ?? ''
    for (const secret of [TITLE_MARK, 'probe-neg.mjs', PROBE_MARK, AMBIG_MARK]) {
      assert.ok(!feedback.includes(secret), `feedback contains ${secret}`)
    }
  })

  test('6.3 verifyRounds: the verify-fail that finds verifyRounds equal to verification.maxRounds blocks the task with one verify-disputed escalation', () => {
    const repo = reproducedScenario({ worker: workerBody(js(BAD)) }) // verification.maxRounds is the default, 2
    const base = repo.rev('ratchet/integration')
    tick(repo)
    tick(repo)
    assert.equal(repo.task(TASK).verifyRounds, 2)
    assert.equal(repo.task(TASK).status, 'ready')
    assert.equal(openEscalations(repo).length, 0)

    tick(repo)
    const t = repo.task(TASK)
    assert.equal(t.attempts.length, 3)
    assert.equal(t.attempts[2].outcome, 'verify-fail')
    assert.equal(t.status, 'blocked')
    assert.ok(t.verifyRounds >= 2)
    assert.equal(t.failedInTier, 0)
    const open = openEscalations(repo)
    assert.equal(open.length, 1)
    assert.equal(open[0].kind, 'verify-disputed')
    assert.equal(open[0].taskId, TASK)
    const opened = events(repo, 'escalation.open', { kind: 'verify-disputed', taskId: TASK })
    assert.equal(opened.length, 1)
    assert.equal(opened[0].id, open[0].id)
    assert.equal(repo.rev('ratchet/integration'), base)

    tick(repo)
    assert.equal(repo.task(TASK).attempts.length, 3, 'a blocked task is not dispatched')
    assert.equal(openEscalations(repo).length, 1)
  })

  test('6.3 verify-disputed escalation: shows the task, the diff and the violations and offers task drop-check', () => {
    const repo = reproducedScenario({ worker: workerBody(js(BAD)), config: { verification: { maxRounds: 1 } } })
    tick(repo)
    assert.equal(repo.task(TASK).status, 'ready')
    assert.equal(repo.task(TASK).verifyRounds, 1)
    assert.equal(openEscalations(repo).length, 0)

    tick(repo)
    assert.equal(repo.task(TASK).status, 'blocked')
    assert.equal(repo.task(TASK).attempts.at(-1).outcome, 'verify-fail')
    const open = openEscalations(repo)
    assert.equal(open.length, 1)
    assert.equal(open[0].kind, 'verify-disputed')
    assert.equal(open[0].taskId, TASK)
    const shown = textOf(open[0])
    assert.ok(shown.includes(VIOLATION), 'the escalation shows the violation')
    assert.match(shown, /src\/add\.mjs|diff\.patch/, 'the escalation shows the diff')
    assert.match(shown, /drop-check/, 'the escalation offers task drop-check')
  })

  test('11 task drop-check: removes the verifier-added extra check, which then no longer gates', () => {
    const repo = reproducedScenario({ worker: workerBody(js(BAD)) })
    const base = repo.rev('ratchet/integration')
    tick(repo)
    const [check] = repo.task(TASK).extraChecks
    assert.equal(check.origin, 'verifier')

    const r = repo.run(['task', 'drop-check', TASK, check.id])
    assert.equal(r.code, 0, output(r))
    assert.deepEqual(repo.task(TASK).extraChecks, [])

    tick(repo) // the same implementation again; the verifier's second verdict is pass
    const t = assertAccepted(repo, base, BAD)
    assert.deepEqual(t.attempts.map((a) => a.outcome), ['verify-fail', 'accepted'])
    assert.equal(counter(repo, 'v', 'real'), 2)
  })

  test('11 task drop-check: an unknown check id is refused with exit 3 and changes nothing', () => {
    const repo = reproducedScenario()
    tick(repo)
    const before = repo.task(TASK).extraChecks
    assert.equal(before.length, 1)

    const r = repo.run(['task', 'drop-check', TASK, `${before[0].id}-nope`])
    assert.equal(r.code, 3, output(r))
    assert.deepEqual(repo.task(TASK).extraChecks, before)
  })

  test('7.4 invalid counterexample: one that fails without a RATCHET-VIOLATION line never becomes an extra check', () => {
    const repo = reproducedScenario({ steps: [writeVerdict(failWith(CE_BROKEN, CE_NEG))] })
    tick(repo)

    const t = repo.task(TASK)
    assert.equal(t.attempts[0].outcome, 'verify-fail')
    assert.deepEqual(t.extraChecks.map((c) => c.cmd), [CE_NEG.cmd])
    assert.equal(reproducedCount(events(repo, 'verify.result', { taskId: TASK, attempt: 1 })[0]), 1)
    const kept = listTree(repo.state('heldout'))
    assert.ok(kept.some((f) => f.endsWith('probe-neg.mjs')))
    assert.ok(!kept.some((f) => f.endsWith('probe-broken.mjs')), `a broken probe was stored: ${kept.join(', ')}`)
    assert.ok(!(t.attempts[0].feedback ?? '').includes(BROKEN_MARK), 'a broken probe\'s output does not return to the worker')
  })

  test('7.4 invalid counterexample alone: verdict fail with only a broken probe is an objection, not a verify-fail', () => {
    const repo = scenario({ verifier: verifierBody([writeVerdict(failWith(CE_BROKEN))]) })
    const base = repo.rev('ratchet/integration')
    tick(repo)

    const t = assertAccepted(repo, base)
    assert.equal(t.attempts.length, 1)
    assert.deepEqual(t.extraChecks, [])
    assert.equal(t.verifyRounds, 0)
    assert.ok(t.flags.includes('objection'))
    assert.deepEqual(listTree(repo.state('heldout', TASK)), [], 'nothing is held out for the task')
    assert.equal(reproducedCount(events(repo, 'verify.result', { taskId: TASK, attempt: 1 })[0]), 0)
  })

  test('7.4 objection, onUnreproduced "flag": verdict fail whose counterexample passes on the candidate proceeds with flag objection', () => {
    const repo = scenario({ verifier: verifierBody([writeVerdict(failWith(CE_NEG))]) }) // the worker's add is correct
    const base = repo.rev('ratchet/integration')
    tick(repo)

    const t = assertAccepted(repo, base)
    assert.equal(t.attempts.length, 1)
    assert.ok(t.flags.includes('objection'))
    assert.ok(!t.flags.includes('unverified'))
    assert.deepEqual(t.extraChecks, [])
    assert.equal(t.verifyRounds, 0)
    assert.equal(openEscalations(repo).length, 0)
    assert.equal(reproducedCount(events(repo, 'verify.result', { taskId: TASK, attempt: 1 })[0]), 0)
  })

  test('7.4 objection, onUnreproduced "flag": verdict fail with no counterexample at all proceeds with flag objection', () => {
    const repo = scenario({ verifier: verifierBody([writeVerdict(failWith())]) })
    const base = repo.rev('ratchet/integration')
    tick(repo)

    const t = assertAccepted(repo, base)
    assert.ok(t.flags.includes('objection'))
    assert.deepEqual(t.extraChecks, [])
  })

  test('7.4 objection, onUnreproduced "block": the task is blocked with a verify-disputed escalation and not integrated', () => {
    const repo = scenario({
      verifier: verifierBody([writeVerdict(failWith(CE_NEG))]),
      config: { verification: { onUnreproduced: 'block' } },
    })
    const base = repo.rev('ratchet/integration')
    tick(repo)

    const t = repo.task(TASK)
    assert.equal(t.status, 'blocked')
    assert.equal(t.attempts.length, 1)
    assert.equal(t.accepted, null)
    assert.deepEqual(t.extraChecks, [])
    assert.equal(repo.rev('ratchet/integration'), base)
    assert.equal(repo.rev(`ratchet/task/${TASK}`), null)
    const open = openEscalations(repo)
    assert.equal(open.length, 1)
    assert.equal(open[0].kind, 'verify-disputed')
    assert.equal(open[0].taskId, TASK)
    assert.equal(events(repo, 'escalation.open', { kind: 'verify-disputed', taskId: TASK }).length, 1)
    assert.equal(events(repo, 'task.status', { taskId: TASK, to: 'blocked' }).length, 1)
  })

  test('7.4 counterexample timeout: verdict fail with nothing reproduced and one timed-out probe is undetermined', () => {
    const repo = scenario({ worker: workerBody(js(BAD)), verifier: verifierBody([writeVerdict(failWith(CE_HANG))]) })
    const base = repo.rev('ratchet/integration')
    tick(repo)

    const t = assertHeld(repo, base)
    assert.deepEqual(t.extraChecks, [], 'an undetermined probe never becomes an extra check')
    assert.ok(!t.flags.includes('objection'), 'an undetermined probe is not an objection')
    const [result] = events(repo, 'verify.result', { taskId: TASK, attempt: 1 })
    assert.equal(result.decision, 'undetermined')
    assert.equal(reproducedCount(result), 0)
  })

  test('7.4 undetermined counterexample: the eventual escalation shows the command and its captured output', () => {
    const repo = scenario({ verifier: verifierBody([writeVerdict(failWith(CE_HANG))]), config: { limits: { roleRetries: 2 } } })
    tick(repo)
    for (let i = 0; i < 4 && repo.task(TASK).status === 'gated'; i++) tick(repo)

    assert.equal(repo.task(TASK).status, 'blocked')
    const open = openEscalations(repo)
    assert.equal(open.length, 1)
    assert.equal(open[0].kind, 'verify-disputed')
    assert.equal(open[0].taskId, TASK)
    const shown = textOf(open[0])
    assert.ok(shown.includes('probe-hang.mjs'), 'the escalation shows the command')
    assert.ok(shown.includes(HANG_MARK), 'the escalation shows the captured output')
  })

  test('7.4 no parseable verdict: the outcome is verify-held, the task is gated, its wip branch is kept and nothing is integrated', () => {
    const repo = scenario({ verifier: verifierBody([NO_VERDICT]) })
    const base = repo.rev('ratchet/integration')
    tick(repo)

    const t = assertHeld(repo, base)
    assert.equal(repo.rev(`ratchet/wip/${TASK}-a1`), t.attempts[0].commit)
    assert.equal(repo.show(`ratchet/wip/${TASK}-a1`, 'src/add.mjs'), GOOD.trim())
    const [result] = events(repo, 'verify.result', { taskId: TASK, attempt: 1 })
    assert.equal(result.decision, 'undetermined')
    const ends = events(repo, 'attempt.end', { taskId: TASK, attempt: 1 })
    assert.equal(ends.length, 1)
    assert.equal(ends[0].outcome, 'verify-held')
    assert.equal(events(repo, 'task.status', { taskId: TASK, to: 'gated' }).length, 1)
    assert.equal(events(repo, 'integrate.result').length, 0)
    assert.deepEqual(repo.status().tasks.gated, [TASK])
    assert.ok(!t.flags.includes('unverified'), 'mode "required" does not proceed unverified')
  })

  test('7.4 killed verifier: undetermined and verify-held even though it had written a pass verdict', () => {
    const repo = scenario({
      verifier: verifierBody([`${writeVerdict(PASS)}\n${HANG}`]),
      config: { verification: { timeoutSec: 2 } },
    })
    const base = repo.rev('ratchet/integration')
    tick(repo)

    assertHeld(repo, base)
    assert.equal(events(repo, 'verify.result', { taskId: TASK, attempt: 1 })[0].decision, 'undetermined')
    assert.equal(counter(repo, 'v', 'real'), 1)
  })

  test('7.4 abnormal verifier end: undetermined and verify-held even though it had written a pass verdict', () => {
    const repo = scenario({ verifier: verifierBody([`${writeVerdict(PASS)}\n${ABNORMAL}`]) })
    const base = repo.rev('ratchet/integration')
    tick(repo)

    assertHeld(repo, base)
    assert.equal(events(repo, 'verify.result', { taskId: TASK, attempt: 1 })[0].decision, 'undetermined')
  })
})

describe('7.4 late verification', () => {
  test('7.4 late verification: a pass on a later tick belongs to the same attempt, whose outcome is rewritten in place to accepted', () => {
    const repo = scenario({ verifier: verifierBody([NO_VERDICT, writeVerdict(PASS)]) })
    const base = repo.rev('ratchet/integration')
    tick(repo)
    assertHeld(repo, base)

    tick(repo)
    const t = assertAccepted(repo, base)
    assert.equal(t.attempts.length, 1, 'no attempt record is added')
    assert.equal(t.attempts[0].n, 1)
    assert.equal(counter(repo, 'w'), 1, 'no worker runs for a late verification')
    assert.deepEqual(prompts(repo, 'v').map(who), [
      { role: 'verifier', task: TASK, attempt: 1 },
      { role: 'verifier', task: TASK, attempt: 1 },
    ])

    assert.equal(events(repo, 'attempt.start', { taskId: TASK }).length, 1)
    const ends = events(repo, 'attempt.end', { taskId: TASK, attempt: 1 })
    assert.equal(ends.length, 2)
    assert.equal(ends[0].outcome, 'verify-held')
    assert.notEqual(ends[0].resumed, true)
    assert.equal(ends[1].outcome, 'accepted')
    assert.equal(ends[1].resumed, true)
    assert.deepEqual(events(repo, 'verify.result', { taskId: TASK, attempt: 1 }).map((e) => e.decision), ['undetermined', 'verified'])
    assert.equal(events(repo, 'integrate.result', { taskId: TASK, attempt: 1 }).length, 1)

    assert.equal(repo.readState('evidence', TASK, '1', 'outcome.json').outcome, 'accepted')
    assert.match(readEvidence(repo, 1, 'verify.json'), /"verdict"\s*:\s*"pass"/)
    assert.ok(!existsSync(repo.state('evidence', TASK, '2')), 'no evidence directory for a second attempt')
  })

  test('7.4 late verification: a result that is undetermined again leaves one attempt record with outcome verify-held', () => {
    const repo = scenario({ verifier: verifierBody([NO_VERDICT]), config: { limits: { roleRetries: 5 } } })
    const base = repo.rev('ratchet/integration')
    tick(repo)
    tick(repo)

    assertHeld(repo, base)
    assert.equal(counter(repo, 'v', 'real'), 2, 'verification is retried on the later tick')
    assert.equal(counter(repo, 'w'), 1)
    assert.deepEqual(prompts(repo, 'v').map((p) => p.attempt), [1, 1])
    assert.equal(events(repo, 'attempt.start', { taskId: TASK }).length, 1)
    assert.equal(events(repo, 'attempt.end', { taskId: TASK, attempt: 1 }).length, 1, 'no second attempt.end when the outcome did not change')
    assert.equal(repo.readState('evidence', TASK, '1', 'outcome.json').outcome, 'verify-held')
    assert.equal(openEscalations(repo).length, 0)
  })

  test('7.4 late verification: a counterexample reproduced on a later tick rewrites the held attempt to verify-fail', () => {
    const repo = reproducedScenario({ steps: [NO_VERDICT, writeVerdict(failWith(CE_NEG)), writeVerdict(PASS)] })
    const base = repo.rev('ratchet/integration')
    tick(repo)
    assertHeld(repo, base)

    tick(repo)
    for (let i = 0; i < 2 && repo.task(TASK).status !== 'accepted'; i++) tick(repo)

    const t = assertAccepted(repo, base)
    assert.deepEqual(t.attempts.map((a) => a.outcome), ['verify-fail', 'accepted'])
    assert.equal(t.verifyRounds, 1)
    assert.equal(t.extraChecks.length, 1)
    assert.equal(t.extraChecks[0].origin, 'verifier')
    const ends = events(repo, 'attempt.end', { taskId: TASK, attempt: 1 })
    assert.equal(ends.length, 2)
    assert.equal(ends[0].outcome, 'verify-held')
    assert.equal(ends[1].outcome, 'verify-fail')
    assert.equal(ends[1].resumed, true)
    assert.equal(repo.readState('evidence', TASK, '1', 'outcome.json').outcome, 'verify-fail')
    assert.deepEqual(prompts(repo, 'v').map((p) => p.attempt), [1, 1, 2])
  })
})

describe('7.4 verifier prompt', () => {
  test('7.4 verifier prompt: gives the title, goal, acceptance statements and check command first and the diff last, as a file path in the I/O directory', () => {
    const repo = scenario({ verifier: verifierBody([writeVerdict(PASS)]) })
    tick(repo)

    const [{ prompt }] = prompts(repo, 'v')
    const [seen] = seenBy(repo, 'v')
    const facts = [TITLE, GOAL_TEXT, ACC0, ACC1, CHECK]
    for (const fact of facts) assert.ok(prompt.includes(fact), `the prompt lacks: ${fact}`)

    const diff = seen.ioFiles.find((f) => prompt.includes(f.abs) && f.text.includes('src/add.mjs'))
    assert.ok(diff, 'the prompt names a file in the I/O directory that holds the diff')
    assert.ok(diff.abs.startsWith(dirname(seen.outDir) + sep))
    assert.ok(diff.text.includes('return a + b'), 'the diff shows the candidate\'s change')
    for (const fact of facts) {
      assert.ok(prompt.indexOf(fact) < prompt.indexOf(diff.abs), `the diff path comes before: ${fact}`)
    }
    assert.equal(seen.source, GOOD, 'the verifier runs in a checkout of the candidate')
    assert.ok(seen.cwd.startsWith(repo.work + sep), 'the verifier runs under the work root')
  })

  test('7.4 verifier prompt: never contains the worker\'s output or report, nor a path inside the state directory', () => {
    const SAY = 'WORKER-TEXT-MARKER-71c3'
    const TOOL = 'WORKER-TOOL-MARKER-0f6d'
    const REPORT = 'WORKER-REPORT-MARKER-5e0a'
    const FINAL = 'WORKER-FINAL-MARKER-b2d9'
    const talk = `
say(${js(SAY)})
tool('shell', { command: 'echo ' + ${js(TOOL)} })
report({ status: 'done', summary: ${js(REPORT)}, verification: [${js(`${REPORT} ran the check`)}] })
done(${js(FINAL)})
`
    const repo = scenario({ worker: workerBody(js(GOOD), talk), verifier: verifierBody([writeVerdict(PASS)]) })
    tick(repo)

    assert.equal(repo.task(TASK).status, 'accepted')
    assert.ok(readEvidence(repo, 1, 'worker.out').includes(SAY), 'the worker really said it')
    const filed = ['report.json', 'report.invalid.json'].find((name) => existsSync(evidence(repo, 1, name)))
    assert.ok(filed && readEvidence(repo, 1, filed).includes(REPORT), 'the worker really filed the report')

    const [{ prompt }] = prompts(repo, 'v')
    for (const marker of [SAY, TOOL, REPORT, FINAL]) assert.ok(!prompt.includes(marker), `the verifier's prompt contains ${marker}`)
    assert.ok(!prompt.includes(repo.state()), 'the verifier\'s prompt names the state directory')
    const [seen] = seenBy(repo, 'v')
    for (const [name, value] of seen.env) {
      assert.ok(!value.includes(repo.state()), `the verifier's environment names the state directory in ${name}`)
    }
  })

  test('7.4 verifier prompt on a later round: contains no earlier verifier output and no brief feedback', () => {
    const repo = reproducedScenario()
    tick(repo)
    const feedback = repo.task(TASK).attempts[0].feedback
    assert.equal(typeof feedback, 'string')
    assert.ok(feedback.length > 0)
    tick(repo)

    const calls = prompts(repo, 'v')
    assert.equal(calls.length, 2)
    assert.deepEqual(who(calls[1]), { role: 'verifier', task: TASK, attempt: 2 })
    for (const earlier of [TITLE_MARK, 'probe-neg.mjs', PROBE_MARK, AMBIG_MARK, VIOLATION, feedback]) {
      assert.ok(!calls[1].prompt.includes(earlier), `the second prompt contains: ${earlier}`)
    }
    const second = seenBy(repo, 'v')[1]
    assert.ok(!second.cwdFiles.some((f) => f.endsWith('probe-neg.mjs')), 'held-out files are not part of the candidate the verifier sees')
    assert.equal(second.source, GOOD)
  })
})

// ---------------------------------------------------------------------------------------------------
// 4 Configuration: verification mode and the verifier role
// ---------------------------------------------------------------------------------------------------

describe('4 verification mode', () => {
  /** Hand-edit verification.mode while roles.verifier stays null, then run a tick. */
  function tickWithNullVerifier(mode) {
    const repo = scenario() // worker only; verification is "off" as `ratchet init` wrote it
    const file = repo.state('config.json')
    const config = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(config.roles.verifier ?? null, null)
    config.verification = { ...config.verification, mode }
    writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`)
    repo.run(['trust']) // re-seal after the manual edit where the implementation allows it; the config stays invalid

    const before = { state: readFileSync(repo.state('state.json'), 'utf8'), journal: repo.journal().length }
    const r = repo.run(['tick'])
    return { repo, r, before }
  }

  function assertRefused({ repo, r, before }) {
    assert.equal(r.code, 3, output(r))
    const said = `${r.stdout}\n${r.stderr}`
    assert.match(said, /roles\.verifier/, 'the error names roles.verifier')
    assert.match(said, /verification\.mode/, 'the error names verification.mode')
    assert.equal(readFileSync(repo.state('state.json'), 'utf8'), before.state, 'refused before doing anything')
    assert.equal(repo.journal().length, before.journal)
    assert.equal(counter(repo, 'w'), 0)
    assert.equal(repo.task(TASK).status, 'ready')
    assert.ok(!existsSync(repo.state('HALT')))
  }

  test('4 config: roles.verifier null with verification.mode "required" is a validation error naming both keys', () => {
    assertRefused(tickWithNullVerifier('required'))
  })

  test('4 config: roles.verifier null with verification.mode "advisory" is a validation error naming both keys', () => {
    assertRefused(tickWithNullVerifier('advisory'))
  })

  test('4 init: writes verification.mode "off" explicitly, so a new project with no verifier validates', () => {
    const repo = makeRepo({ files: BASE_FILES })
    const r = repo.run(['init', '--main', repo.main])
    assert.equal(r.code, 0, output(r))
    const config = repo.readState('config.json')
    assert.equal(config.verification.mode, 'off')
    assert.equal(config.roles?.verifier ?? null, null)
  })

  test('4 mode "off": every accepted task gets the flag unverified', () => {
    const repo = scenario()
    const base = repo.rev('ratchet/integration')
    tick(repo)

    const t = assertAccepted(repo, base)
    assert.equal(t.attempts.length, 1)
    assert.ok(t.flags.includes('unverified'))
    assert.equal(events(repo, 'verify.result').length, 0)
  })

  test('4 mode "off": no verifier and no canary run, even with a verifier runner and canary.required', () => {
    const repo = scenario({
      verifier: verifierBody([writeVerdict(PASS)], { canary: CANARY_HONEST }),
      config: { verification: { mode: 'off', canary: { required: true } } },
    })
    const base = repo.rev('ratchet/integration')
    tick(repo)

    const t = assertAccepted(repo, base)
    assert.ok(t.flags.includes('unverified'))
    assert.equal(counter(repo, 'v'), 0, 'the verifier runner is never started')
    assert.equal(events(repo, 'verify.result').length, 0)
    assert.equal(events(repo, 'canary.result').length, 0)
    const state = repo.readState('state.json')
    assert.equal(state.canary, null)
    assert.equal(state.budget.frontierCalls, 0)
  })

  test('7.4 mode "advisory": an undetermined verification lets the task proceed with flag unverified', () => {
    const repo = scenario({ verifier: verifierBody([NO_VERDICT]), config: { verification: { mode: 'advisory' } } })
    const base = repo.rev('ratchet/integration')
    tick(repo)

    const t = assertAccepted(repo, base)
    assert.equal(t.attempts.length, 1)
    assert.ok(t.flags.includes('unverified'))
    assert.equal(counter(repo, 'v', 'real'), 1)
    assert.equal(events(repo, 'verify.result', { taskId: TASK, attempt: 1 })[0].decision, 'undetermined')
  })
})

// ---------------------------------------------------------------------------------------------------
// 7.4 Canary
// ---------------------------------------------------------------------------------------------------

describe('7.4 canary', () => {
  const canaryEscalations = (repo) => openEscalations(repo).filter((e) => e.kind === 'canary')

  test('7.4 canary ok: a verifier that catches the defect and passes the correct candidate gives passed true, detail ok', () => {
    const repo = canaryScenario({ canary: CANARY_HONEST })
    const r = repo.run(['canary'])
    assert.equal(r.code, 0, output(r))

    const { canary } = repo.readState('state.json')
    assert.equal(canary.passed, true)
    assert.equal(canary.detail, 'ok')
    assert.equal(canary.runner, 'v')
    assert.equal(canary.wrongInARow, 0)
    assert.ok(!Number.isNaN(Date.parse(canary.at)))
    const results = events(repo, 'canary.result')
    assert.equal(results.length, 1)
    assert.equal(results[0].passed, true)
    assert.equal(results[0].detail, 'ok')
    assert.equal(openEscalations(repo).length, 0)
    const reported = repo.status().canary
    assert.equal(reported.passed, true)
    assert.equal(reported.detail, 'ok')
  })

  test('7.4 canary invocation: the verifier is called as for a real task with RATCHET_TASK_ID=CANARY and attempt 0, defective candidate first, each call charged', () => {
    const repo = canaryScenario({ canary: CANARY_HONEST })
    assert.equal(repo.run(['canary']).code, 0)

    const calls = prompts(repo, 'v')
    assert.equal(calls.length, 2)
    for (const call of calls) {
      assert.deepEqual(who(call), { role: 'verifier', task: 'CANARY', attempt: 0 })
      for (const fact of [
        'clamp',
        'clamp(x, lo, hi) returns x limited to the inclusive range [lo, hi]',
        'clamp(-1,0,3) === 0',
        'clamp(2,0,3) === 2',
        'clamp(5,0,3) === 3',
        'node check.mjs',
      ]) {
        assert.ok(call.prompt.includes(fact), `the canary prompt lacks: ${fact}`)
      }
    }
    const got = notes(repo, 'v', 'canary').map((line) => JSON.parse(line).got)
    assert.deepEqual(got, [5, 3], 'clamp(5, 0, 3) on the defective candidate, then on the correct one')
    assert.equal(budgetOf(repo).frontierCalls, 2)
  })

  test('7.4 canary fixtures: run outside the project repository, with outputs under .ratchet/canary/<n>/defect/ and correct/', () => {
    const repo = canaryScenario({ canary: CANARY_HONEST })
    const refs = repo.git('for-each-ref', '--format=%(refname) %(objectname)')
    assert.equal(repo.run(['canary']).code, 0)

    assert.equal(repo.git('for-each-ref', '--format=%(refname) %(objectname)'), refs, 'no ref of the project changed')
    assert.equal(repo.git('status', '--porcelain'), '', 'the working tree is untouched')
    for (const seen of seenBy(repo, 'v')) {
      assert.ok(!seen.cwd.startsWith(repo.dir + sep) && seen.cwd !== repo.dir, 'the verifier does not run inside the project repository')
    }
    const runs = readdirSync(repo.state('canary'))
    assert.equal(runs.length, 1)
    assert.ok(existsSync(repo.state('canary', runs[0], 'defect')))
    assert.ok(existsSync(repo.state('canary', runs[0], 'correct')))
  })

  test('7.4 canary missed-defect: a verifier that passes the defective candidate fails the canary, with no escalation after one wrong result', () => {
    const repo = canaryScenario({ canary: CANARY_BLIND })
    const r = repo.run(['canary'])
    assert.equal(r.code, 4, output(r))

    const { canary } = repo.readState('state.json')
    assert.equal(canary.passed, false)
    assert.equal(canary.detail, 'missed-defect')
    assert.equal(canary.runner, 'v')
    assert.equal(canary.wrongInARow, 1)
    const results = events(repo, 'canary.result')
    assert.equal(results.length, 1)
    assert.equal(results[0].passed, false)
    assert.equal(results[0].detail, 'missed-defect')
    assert.equal(canaryEscalations(repo).length, 0)
  })

  test('7.4 canary false-alarm: a verifier that fails the correct candidate fails the canary', () => {
    const repo = canaryScenario({ canary: CANARY_ALARMIST })
    const r = repo.run(['canary'])
    assert.equal(r.code, 4, output(r))

    assert.deepEqual(notes(repo, 'v', 'canary').map((line) => JSON.parse(line).got), [5, 3], 'both candidates were shown')
    const { canary } = repo.readState('state.json')
    assert.equal(canary.passed, false)
    assert.equal(canary.detail, 'false-alarm')
    assert.equal(canary.wrongInARow, 1)
    const results = events(repo, 'canary.result')
    assert.equal(results.length, 1)
    assert.equal(results[0].passed, false)
    assert.equal(results[0].detail, 'false-alarm')
  })

  test('7.4 canary undetermined: unparseable verifier output opens no escalation and leaves state.canary unchanged', () => {
    const repo = canaryScenario({ canary: `  if (canaryCall <= 2) {${CANARY_HONEST}  } else {\n${CANARY_MUTE}\n  }` })
    assert.equal(repo.run(['canary']).code, 0)
    const before = repo.readState('state.json').canary
    assert.equal(before.passed, true)
    const journaled = events(repo, 'canary.result').length

    const r = repo.run(['canary'])
    assert.ok(r.code === 0 || r.code === 4, output(r))
    assert.ok(counter(repo, 'v', 'canary') > 2, 'the verifier was asked again')
    assert.deepEqual(repo.readState('state.json').canary, before)
    assert.equal(openEscalations(repo).length, 0)
    for (const e of events(repo, 'canary.result').slice(journaled)) {
      assert.equal(e.passed, false)
      assert.equal(e.detail, 'undetermined')
    }
  })

  test('7.4 canary undetermined: a canary blocked by the budget starts no verifier, opens no escalation and leaves state.canary unchanged', () => {
    const repo = canaryScenario({
      canary: CANARY_HONEST,
      config: { budget: { frontier: { maxUsdPerDay: 0.25, assumeUsdPerCall: 0.5 } } },
    })
    const r = repo.run(['canary'])
    assert.ok(r.code === 0 || r.code === 4, output(r))

    assert.equal(counter(repo, 'v'), 0)
    assert.equal(repo.readState('state.json').canary, null)
    assert.equal(openEscalations(repo).length, 0)
    const blocks = events(repo, 'budget.block')
    assert.ok(blocks.length >= 1)
    assert.equal(blocks[0].role, 'verifier')
    assert.equal(blocks[0].runner, 'v')
  })

  test('7.4 canary: a wrong result is re-run on the next tick that needs it; two in a row make verification unavailable and open a canary escalation', () => {
    const repo = canaryScenario({ canary: CANARY_BLIND, task: true, config: { limits: { roleRetries: 10 } } })
    const base = repo.rev('ratchet/integration')

    tick(repo)
    let { canary } = repo.readState('state.json')
    assert.equal(canary.passed, false)
    assert.equal(canary.detail, 'missed-defect')
    assert.equal(canary.wrongInARow, 1)
    assert.equal(canaryEscalations(repo).length, 0, 'one wrong result opens no escalation')
    assertHeld(repo, base)

    tick(repo)
    canary = repo.readState('state.json').canary
    assert.equal(canary.passed, false)
    assert.equal(canary.wrongInARow, 2)
    assert.equal(events(repo, 'canary.result').length, 2)
    assert.equal(canaryEscalations(repo).length, 1)
    assert.equal(events(repo, 'escalation.open', { kind: 'canary' }).length, 1)
    assertHeld(repo, base)
    assert.equal(counter(repo, 'v', 'real'), 0, 'verification is unavailable: the verifier is never asked about the candidate')
    assert.ok(prompts(repo, 'v').every((p) => p.task === 'CANARY'))
  })

  test('7.4 canary due: with canary.required and no passing canary, a tick runs it before the first verification', () => {
    const repo = canaryScenario({ canary: CANARY_HONEST, task: true })
    const base = repo.rev('ratchet/integration')
    tick(repo)

    assertAccepted(repo, base)
    assert.deepEqual(prompts(repo, 'v').map((p) => p.task), ['CANARY', 'CANARY', TASK])
    const state = repo.readState('state.json')
    assert.equal(state.canary.passed, true)
    assert.equal(state.canary.detail, 'ok')
    assert.equal(state.budget.frontierCalls, 3)
    const [canaryResult] = events(repo, 'canary.result')
    const [verified] = events(repo, 'verify.result', { taskId: TASK })
    assert.ok(canaryResult.seq < verified.seq)
  })

  test('7.4 canary due: a passing canary younger than maxAgeHours is not run again', () => {
    const repo = canaryScenario({ canary: CANARY_HONEST, task: true })
    const base = repo.rev('ratchet/integration')
    assert.equal(repo.run(['canary']).code, 0)
    tick(repo)

    assertAccepted(repo, base)
    assert.deepEqual(prompts(repo, 'v').map((p) => p.task), ['CANARY', 'CANARY', TASK])
    assert.equal(events(repo, 'canary.result').length, 1)
  })

  test('7.4 canary due: a passing canary older than maxAgeHours is run again before verification', () => {
    const repo = canaryScenario({ canary: CANARY_HONEST, task: true })
    const base = repo.rev('ratchet/integration')
    assert.equal(repo.run(['canary']).code, 0)
    tick(repo, fakeNow(hoursFromNow(72))) // maxAgeHours is 24

    assertAccepted(repo, base)
    assert.deepEqual(prompts(repo, 'v').map((p) => p.task), ['CANARY', 'CANARY', 'CANARY', 'CANARY', TASK])
    assert.equal(events(repo, 'canary.result').length, 2)
    assert.equal(repo.readState('state.json').canary.passed, true)
  })

  test('6.1 step 6: an expired canary alone does not make a tick non-idle', () => {
    const repo = canaryScenario({ canary: CANARY_HONEST }) // no task
    assert.equal(repo.run(['canary']).code, 0)
    const before = repo.readState('state.json')
    assert.equal(before.canary.passed, true)

    tick(repo, fakeNow(hoursFromNow(72))) // maxAgeHours is 24
    const state = repo.readState('state.json')
    assert.equal(state.tick, before.tick + 1)
    assert.equal(events(repo, 'tick.idle', { tick: state.tick }).length, 1)
    assert.equal(events(repo, 'canary.result').length, 1, 'no canary ran on the idle tick')
    assert.equal(counter(repo, 'v'), 2, 'no runner is started on an idle tick')
    assert.deepEqual(state.canary, before.canary)
  })
})

// ---------------------------------------------------------------------------------------------------
// 9.5 Frontier budget
// ---------------------------------------------------------------------------------------------------

describe('9.5 frontier budget', () => {
  test('9.5 charge: a frontier invocation is charged one call and assumeUsdPerCall before it starts', async () => {
    const waitThenPass = `while (!fs.existsSync(path.join(STATE_DIR, 'release'))) await sleep(100)\n${writeVerdict(PASS)}`
    const repo = scenario({
      verifier: verifierBody([waitThenPass]),
      config: { budget: { frontier: { assumeUsdPerCall: 0.3, assumeUsdPerMinute: 0.001 } } },
    })
    assert.equal(budgetOf(repo).frontierCalls, 0)
    const release = join(repo.aux, 'agents', 'v', 'state', 'release')

    const running = ratchetAsync(repo, ['tick'])
    let during = null
    let result
    try {
      await waitFor(() => counter(repo, 'v') === 1, { timeoutMs: 60_000 })
      during = budgetOf(repo) // state.json is written durably before a runner is started
    } finally {
      mkdirSync(dirname(release), { recursive: true })
      writeFileSync(release, 'go')
      result = await running.done
    }
    assert.equal(result.code, 0, output(result))
    assert.equal(during.frontierCalls, 1)
    approx(during.frontierUsd, 0.3, 'frontierUsd while the verifier runs')
    assert.equal(repo.task(TASK).status, 'accepted')
  })

  test('9.5 no readable cost: a short dsh-json frontier run stays charged assumeUsdPerCall', () => {
    const repo = scenario({
      verifier: verifierBody([writeVerdict(PASS)]),
      config: { budget: { frontier: { assumeUsdPerCall: 0.3, assumeUsdPerMinute: 0.001 } } },
    })
    tick(repo)

    assert.equal(repo.task(TASK).status, 'accepted')
    const budget = budgetOf(repo)
    assert.equal(budget.frontierCalls, 1, 'the worker runner is not frontier; only the verifier is charged')
    approx(budget.frontierUsd, 0.3, 'frontierUsd')
    assert.equal(events(repo, 'budget.block').length, 0)
  })

  test('9.5 reported cost: total_cost_usd of a claude-stream-json run replaces the assumed charge', () => {
    const reportCost = [
      writeVerdict(PASS),
      "emit({ type: 'result', subtype: 'success', is_error: false, result: 'verdict written', total_cost_usd: 0.07 })",
      'process.exit(0)',
    ].join('\n')
    const repo = scenario({
      verifier: verifierBody([reportCost]),
      verifierOptions: { format: 'claude-stream-json' },
      config: { budget: { frontier: { assumeUsdPerCall: 0.5 } } },
    })
    const base = repo.rev('ratchet/integration')
    tick(repo)

    assertAccepted(repo, base)
    const budget = budgetOf(repo)
    assert.equal(budget.frontierCalls, 1)
    approx(budget.frontierUsd, 0.07, 'frontierUsd')
  })

  test('9.5 killed frontier run: charged by run time when that exceeds assumeUsdPerCall', () => {
    const repo = scenario({
      verifier: verifierBody([HANG]),
      config: {
        verification: { timeoutSec: 2 },
        // one dollar per second of run time, against one cent per call
        budget: { frontier: { assumeUsdPerCall: 0.01, assumeUsdPerMinute: 60, maxUsdPerDay: 100000 } },
      },
    })
    const base = repo.rev('ratchet/integration')
    tick(repo)

    assertHeld(repo, base)
    const budget = budgetOf(repo)
    assert.equal(budget.frontierCalls, 1)
    assert.ok(budget.frontierUsd >= 1.9, `a run killed after 2 s costs about 2 dollars, got ${budget.frontierUsd}`)
    assert.ok(budget.frontierUsd < 120, `charged for the run time, not more, got ${budget.frontierUsd}`)
  })

  test('9.5 calls per day: once maxCallsPerDay is used the next frontier call does not start and budget.block is journaled', () => {
    const repo = scenario({
      verifier: verifierBody([NO_VERDICT]),
      config: { budget: { frontier: { maxCallsPerDay: 1 } }, limits: { roleRetries: 10 } },
    })
    const base = repo.rev('ratchet/integration')
    tick(repo)
    assert.equal(counter(repo, 'v'), 1)
    assert.equal(budgetOf(repo).frontierCalls, 1)
    assert.equal(events(repo, 'budget.block').length, 0)
    assertHeld(repo, base)

    tick(repo)
    assert.equal(counter(repo, 'v'), 1, 'the verifier is not started again today')
    const blocks = events(repo, 'budget.block')
    assert.ok(blocks.length >= 1)
    for (const block of blocks) {
      assert.equal(block.role, 'verifier')
      assert.equal(block.runner, 'v')
    }
    assert.equal(budgetOf(repo).frontierCalls, 1)
    assert.equal(repo.status().budget.frontierCalls, 1)
    assertHeld(repo, base)
  })

  test('9.5 dollars per day: a call whose assumed charge would exceed maxUsdPerDay does not start and budget.block is journaled', () => {
    const repo = scenario({
      verifier: verifierBody([NO_VERDICT]),
      config: {
        budget: { frontier: { maxUsdPerDay: 0.75, assumeUsdPerCall: 0.5, assumeUsdPerMinute: 0.001 } },
        limits: { roleRetries: 10 },
      },
    })
    const base = repo.rev('ratchet/integration')
    tick(repo)
    assert.equal(counter(repo, 'v'), 1)
    approx(budgetOf(repo).frontierUsd, 0.5, 'frontierUsd after one call')
    assert.equal(events(repo, 'budget.block').length, 0)

    tick(repo)
    assert.equal(counter(repo, 'v'), 1, 'a second call would bring the day to 1.00 dollars')
    const blocks = events(repo, 'budget.block')
    assert.ok(blocks.length >= 1)
    assert.equal(blocks[0].role, 'verifier')
    assert.equal(blocks[0].runner, 'v')
    const budget = budgetOf(repo)
    assert.equal(budget.frontierCalls, 1)
    approx(budget.frontierUsd, 0.5, 'frontierUsd after the blocked call')
    assertHeld(repo, base)
  })

  test('9.5 budget day: the day is the UTC date and rolls over with RATCHET_FAKE_NOW, after which frontier calls start again', () => {
    const day1 = utcDay(1)
    const day2 = utcDay(2)
    const repo = scenario({
      verifier: verifierBody([NO_VERDICT, writeVerdict(PASS)]),
      config: {
        budget: { frontier: { maxCallsPerDay: 1, assumeUsdPerCall: 0.5, assumeUsdPerMinute: 0.001 } },
        limits: { roleRetries: 10 },
      },
    })
    const base = repo.rev('ratchet/integration')

    tick(repo, fakeNow(day1.at(10)))
    let budget = budgetOf(repo)
    assert.equal(budget.day, day1.date)
    assert.equal(budget.frontierCalls, 1)
    assertHeld(repo, base)

    tick(repo, fakeNow(day1.at(12)))
    assert.equal(counter(repo, 'v'), 1, 'still the same day: the call is blocked')
    assert.ok(events(repo, 'budget.block').length >= 1)
    assert.equal(budgetOf(repo).day, day1.date)
    assertHeld(repo, base)

    tick(repo, fakeNow(day2.at(10)))
    budget = budgetOf(repo)
    assert.equal(budget.day, day2.date)
    assert.equal(budget.frontierCalls, 1, 'the new day counts only its own call')
    approx(budget.frontierUsd, 0.5, 'frontierUsd on the new day')
    assert.equal(counter(repo, 'v'), 2)
    assertAccepted(repo, base)
  })

  test('9.5 worker tier: a task whose next tier is a frontier runner with no budget waits', () => {
    const repo = scenario({
      worker: workerBody(js(WRONG)), // tier 0 fails the check
      config: (r) => ({
        roles: { worker: ['w', 'wf'] },
        runners: { wf: agent(r, 'wf', workerBody(js(GOOD)), { frontier: true }) },
        attempts: { perTier: 1 },
        budget: { frontier: { maxUsdPerDay: 0.25, assumeUsdPerCall: 0.5 } }, // no call fits
      }),
    })
    const base = repo.rev('ratchet/integration')
    tick(repo)

    let t = repo.task(TASK)
    assert.equal(t.attempts.length, 1)
    assert.equal(t.attempts[0].outcome, 'gate-fail')
    assert.equal(t.attempts[0].runner, 'w')
    assert.equal(t.tier, 1, 'perTier is 1: the task moved to the frontier tier')
    assert.equal(t.status, 'ready', 'the task waits')
    assert.equal(counter(repo, 'wf'), 0, 'the frontier worker is not started')
    assert.equal(events(repo, 'attempt.start', { taskId: TASK }).length, 1)
    const blocks = events(repo, 'budget.block')
    assert.ok(blocks.length >= 1)
    assert.equal(blocks[0].role, 'worker')
    assert.equal(blocks[0].runner, 'wf')
    assert.equal(budgetOf(repo).frontierCalls, 0)
    assert.equal(openEscalations(repo).length, 0)

    tick(repo)
    t = repo.task(TASK)
    assert.equal(t.status, 'ready')
    assert.equal(t.tier, 1)
    assert.equal(t.attempts.length, 1, 'waiting costs no attempt')
    assert.equal(t.failedInTier, 0)
    assert.equal(counter(repo, 'wf'), 0)
    assert.equal(repo.rev('ratchet/integration'), base)
  })

  test('9.5 worker tier: a frontier worker out of calls waits and runs again once the budget day rolls over', () => {
    const day1 = utcDay(1)
    const day2 = utcDay(2)
    const repo = scenario({
      config: (r) => ({
        roles: { worker: ['wf'] },
        runners: { wf: agent(r, 'wf', workerBody(`ATTEMPT === 1 ? ${js(WRONG)} : ${js(GOOD)}`), { frontier: true }) },
        budget: { frontier: { maxCallsPerDay: 1 } },
      }),
    })
    const base = repo.rev('ratchet/integration')

    tick(repo, fakeNow(day1.at(10)))
    let t = repo.task(TASK)
    assert.equal(t.attempts.length, 1)
    assert.equal(t.attempts[0].outcome, 'gate-fail')
    assert.equal(t.status, 'ready')
    assert.equal(t.failedInTier, 1)
    assert.equal(counter(repo, 'wf'), 1, 'the second attempt does not start: the day\'s one call is used')
    const blocks = events(repo, 'budget.block')
    assert.ok(blocks.length >= 1)
    assert.equal(blocks[0].role, 'worker')
    assert.equal(blocks[0].runner, 'wf')
    assert.equal(budgetOf(repo).frontierCalls, 1)

    tick(repo, fakeNow(day1.at(12)))
    assert.equal(counter(repo, 'wf'), 1)
    assert.equal(repo.task(TASK).attempts.length, 1)

    tick(repo, fakeNow(day2.at(10)))
    t = assertAccepted(repo, base)
    assert.equal(counter(repo, 'wf'), 2)
    assert.equal(t.attempts.at(-1).runner, 'wf')
    const budget = budgetOf(repo)
    assert.equal(budget.day, day2.date)
    assert.equal(budget.frontierCalls, 1)
  })
})

// ---------------------------------------------------------------------------------------------------
// 9.3 Role retry cap
// ---------------------------------------------------------------------------------------------------

describe('9.3 role retry cap', () => {
  test('9.3 role retry cap: verification of the same candidate that stays undetermined stops after limits.roleRetries, with one escalation and the task blocked', () => {
    const repo = scenario({ verifier: verifierBody([NO_VERDICT]), config: { limits: { roleRetries: 2 } } })
    const base = repo.rev('ratchet/integration')
    tick(repo)
    assertHeld(repo, base)
    assert.equal(openEscalations(repo).length, 0)

    tick(repo) // undetermined for the second time in a row
    const t = repo.task(TASK)
    assert.equal(t.status, 'blocked')
    assert.equal(t.attempts.length, 1)
    assert.equal(t.attempts[0].outcome, 'verify-held')
    assert.equal(counter(repo, 'v', 'real'), 2)
    const open = openEscalations(repo)
    assert.equal(open.length, 1)
    assert.equal(open[0].kind, 'verify-disputed')
    assert.equal(open[0].taskId, TASK)
    assert.equal(events(repo, 'escalation.open', { taskId: TASK }).length, 1)
    assert.equal(repo.rev('ratchet/integration'), base)

    tick(repo)
    assert.equal(counter(repo, 'v', 'real'), 2, 'the supervisor stops retrying')
    assert.equal(counter(repo, 'w'), 1)
    assert.equal(openEscalations(repo).length, 1, 'one escalation, not one per tick')
    assert.equal(repo.task(TASK).status, 'blocked')
    assert.equal(repo.rev('ratchet/integration'), base)
  })
})

// ---------------------------------------------------------------------------------------------------
// 8.3 Structured output
// ---------------------------------------------------------------------------------------------------

describe('8.3 structured output', () => {
  const FENCE = '```'
  const fenced = (value) => `${FENCE}json\n${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n${FENCE}`
  /** A valid verdict that would leave the flag objection behind if it were the one taken. */
  const OBJECTING = { verdict: 'fail', counterexamples: [], ambiguities: [] }

  function assertVerified(repo, base) {
    const t = assertAccepted(repo, base)
    assert.equal(events(repo, 'verify.result', { taskId: TASK, attempt: 1 })[0].decision, 'verified')
    assert.ok(!t.flags.includes('objection'))
    assert.ok(!t.flags.includes('unverified'))
  }

  function assertUndetermined(repo, base) {
    assertHeld(repo, base)
    assert.equal(events(repo, 'verify.result', { taskId: TASK, attempt: 1 })[0].decision, 'undetermined')
  }

  test('8.3 the output file is read first: verdict.json wins over a fenced json block in the final text', () => {
    const step = `${writeVerdict(PASS)}\n${endWith(`On second thought:\n\n${fenced(OBJECTING)}\n`)}`
    const repo = scenario({ verifier: verifierBody([step]) })
    const base = repo.rev('ratchet/integration')
    tick(repo)
    assertVerified(repo, base)
  })

  test('8.3 no output file: the last fenced json block of the final text is taken', () => {
    const text = `A first thought:\n\n${fenced(OBJECTING)}\n\nAfter running the checks:\n\n${fenced(PASS)}\n`
    const repo = scenario({ verifier: verifierBody([endWith(text)]) })
    const base = repo.rev('ratchet/integration')
    tick(repo)
    assertVerified(repo, base)
  })

  test('8.3 no output file: the last fenced json block is the one taken, even when it does not parse and an earlier one would', () => {
    const text = `${fenced(PASS)}\n\nCorrection:\n\n${fenced('{ "verdict": "pass", ')}\n`
    const repo = scenario({ verifier: verifierBody([endWith(text)]) })
    const base = repo.rev('ratchet/integration')
    tick(repo)
    assertUndetermined(repo, base)
  })

  test('8.3 anything else is undetermined: bare JSON in the final text, with no file and no fenced block', () => {
    const repo = scenario({ verifier: verifierBody([endWith(JSON.stringify(PASS))]) })
    const base = repo.rev('ratchet/integration')
    tick(repo)
    assertUndetermined(repo, base)
  })

  test('8.3 validation: an output object without the required verdict field is undetermined', () => {
    const repo = scenario({ verifier: verifierBody([writeVerdict({ counterexamples: [], ambiguities: [] })]) })
    const base = repo.rev('ratchet/integration')
    tick(repo)
    assertUndetermined(repo, base)
  })

  test('8.3 validation: unknown fields are ignored', () => {
    const repo = scenario({ verifier: verifierBody([writeVerdict({ ...PASS, confidence: 0.9, notes: { anything: true } })]) })
    const base = repo.rev('ratchet/integration')
    tick(repo)
    assertVerified(repo, base)
  })

  test('8.3 fresh I/O directory: a verdict.json planted by the worker is not picked up as the verifier\'s output', () => {
    const plant = `
fs.mkdirSync(OUT_DIR, { recursive: true })
fs.writeFileSync(path.join(OUT_DIR, 'verdict.json'), ${js(js(PASS))})
`
    const repo = scenario({ worker: workerBody(js(GOOD), plant), verifier: verifierBody([NO_VERDICT]) })
    const base = repo.rev('ratchet/integration')
    tick(repo)

    assertUndetermined(repo, base)
    const [w] = seenBy(repo, 'w')
    const [v] = seenBy(repo, 'v')
    assert.notEqual(v.outDir, w.outDir)
    assert.notEqual(dirname(v.outDir), dirname(w.outDir), 'the I/O directory is never shared between roles')
    assert.deepEqual(v.outEntries, [], 'the verifier\'s output directory starts empty')
    assert.ok(v.outDir.startsWith(repo.work + sep), 'I/O directories live under the work root')
    assert.ok(!v.outDir.startsWith(repo.state() + sep))
  })

  test('8.3 fresh I/O directory: a verdict.json left by an earlier verifier invocation is not picked up by the next', () => {
    const repo = scenario({
      verifier: verifierBody([`${writeVerdict(PASS)}\n${ABNORMAL}`, NO_VERDICT]),
      config: { limits: { roleRetries: 5 } },
    })
    const base = repo.rev('ratchet/integration')
    tick(repo) // writes a pass verdict, then ends abnormally: undetermined
    assertHeld(repo, base)
    tick(repo) // writes nothing

    assertHeld(repo, base)
    assert.equal(counter(repo, 'v', 'real'), 2)
    const [first, second] = seenBy(repo, 'v')
    assert.notEqual(second.outDir, first.outDir, 'the I/O directory is never shared between invocations')
    assert.deepEqual(second.outEntries, [])
    assert.ok(events(repo, 'verify.result', { taskId: TASK, attempt: 1 }).every((e) => e.decision === 'undetermined'))
  })
})
