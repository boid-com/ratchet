/**
 * Review finding judgment-roles-3: a counterexample file whose name contains a control character passes
 * the reproduction step's path rule (`structured.agentPathProblem`, which refuses NUL but not tab,
 * newline, other C0 characters or DEL), so a reproduced counterexample is adopted as a verifier-origin
 * extra check with its file stored under `heldout/<taskId>/<checkId>/`. The gate then writes held-out
 * files with `gate.writeHeldoutFiles`, which applies `ledger.repoPathProblem` and refuses any control
 * character. The adopted check is therefore `undetermined` on every checkout, re-admission (section 6.3
 * step 3) turns that into `infra` with cause `gate`, no worker runs again, and the second such attempt
 * blocks the task with an `infra` escalation.
 *
 * DESIGN.md:
 * - 3 "Agent-supplied paths": one rule for every path an agent supplies (counterexample `files` keys
 *   included); a path that breaks it fails validation.
 * - 7.4 Reproduction: a counterexample that failed validation is never run (SPEC-ISSUES D-6: `invalid`).
 * - 7.4 Decision: each reproduced counterexample's files "are written by the supervisor into its own gate
 *   and reproduction checkouts after setup". A file that reproduction wrote must be writable by the gate.
 * - 6.3 step 3 / Infra: an undetermined check on CB is `infra` (gate); twice in a row blocks the task.
 *
 * Either fix (refuse such a name at validation, so the counterexample is `invalid`; or let the gate write
 * what reproduction wrote) makes both tests below pass. They fail on the current code.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agent, cleanup, initProject, makeRepo, prompts } from '../helpers/kit.mjs'
import { agentPathProblem } from '../../src/structured.mjs'
import { writeHeldoutFiles } from '../../src/gate.mjs'

after(() => cleanup())

const js = (value) => JSON.stringify(value)
const NODE = /^[A-Za-z0-9_@%+=:,./-]+$/.test(process.execPath) ? process.execPath : js(process.execPath)

const TASK = 'add'
const ACC0 = 'add(1, 2) returns 3'
const ACC1 = 'add(-1, -1) returns -2'
const CHECK = `${NODE} test/add.check.mjs`
const BASE_FILES = {
  'src/add.mjs': "export function add() { throw new Error('not implemented') }\n",
  'test/add.check.mjs': "import assert from 'node:assert/strict'\nimport { add } from '../src/add.mjs'\nassert.equal(add(1, 2), 3)\n",
}
const GOOD = 'export function add(a, b) { return a + b }\n'
/** Passes the check (ACC0) and violates ACC1. */
const BAD = 'export function add(a, b) { return Math.abs(a) + Math.abs(b) }\n'

const PROBE = [
  "import { add } from './src/add.mjs'",
  'const got = add(-1, -1)',
  'if (got !== -2) {',
  "  console.log('RATCHET-VIOLATION: input add(-1,-1); expected -2; observed ' + got)",
  '  process.exitCode = 1',
  '}',
  '',
].join('\n')

/** A valid, reproducible counterexample except that its file name contains a TAB. */
const PROBE_NAME = 'probe\tneg.mjs'
const CE_TAB = {
  title: 'negative operands are summed wrongly',
  acceptance: 1,
  cmd: `${NODE} '${PROBE_NAME}'`,
  timeoutSec: 30,
  files: { [PROBE_NAME]: PROBE },
}
const FAIL_TAB = { verdict: 'fail', counterexamples: [CE_TAB], ambiguities: [] }
const PASS = { verdict: 'pass', counterexamples: [], ambiguities: [] }

const WORKER = `
bump()
write('src/add.mjs', ATTEMPT === 1 ? ${js(BAD)} : ${js(GOOD)})
`
/** First real verification: the tab-named counterexample; afterwards: pass. */
const VERIFIER = `
if (TASK_ID !== 'CANARY') {
  const step = bump('real')
  out('verdict', step === 1 ? ${js(FAIL_TAB)} : ${js(PASS)})
}
`

function setup() {
  const repo = makeRepo({ files: BASE_FILES })
  initProject(repo, {
    config: {
      project: { protected: ['test/**'] },
      roles: { worker: ['w'], verifier: 'v' },
      runners: { w: agent(repo, 'w', WORKER), v: agent(repo, 'v', VERIFIER, { frontier: true }) },
      verification: { mode: 'required' },
      tick: { maxAttempts: 1 },
    },
  })
  const r = repo.run(['task', 'add', '--id', TASK, '--title', 'Implement add', '--goal', 'add(a, b) returns a + b', '--check', CHECK, '--accept', ACC0, '--accept', ACC1])
  assert.equal(r.code, 0, `task add: ${r.stdout}\n${r.stderr}`)
  assert.equal(repo.task(TASK).status, 'ready')
  return repo
}

function snapshot(repo, codes) {
  const t = repo.task(TASK)
  return JSON.stringify({
    tickExitCodes: codes,
    status: t.status,
    statusReason: t.statusReason,
    flags: t.flags,
    extraChecks: t.extraChecks.map((x) => ({ id: x.id, origin: x.origin })),
    attempts: t.attempts.map((a) => ({ n: a.n, outcome: a.outcome, cause: a.cause, ended: a.ended })),
    workerRuns: prompts(repo, 'w').filter((p) => p.role === 'worker').length,
    openEscalations: repo.escalations().filter((e) => e.status === 'open').map((e) => ({ kind: e.kind, question: e.question })),
    readmitDetail: t.attempts.filter((a) => a.outcome === 'infra').map((a) => {
      try {
        return repo.readState('evidence', TASK, String(a.n), 'readmit.json').detail
      } catch {
        return null
      }
    }),
  }, null, 1)
}

describe('judgment-roles-3: one path rule for counterexample files', () => {
  test('7.4 / 6.3: a reproduced counterexample with a tab in a file name never makes the task infra-blocked', () => {
    const repo = setup()
    const codes = []
    for (let i = 0; i < 3; i += 1) codes.push(repo.run(['tick']).code)
    const why = snapshot(repo, codes)
    const t = repo.task(TASK)

    assert.ok(codes.every((code) => code === 0), `every tick exits 0\n${why}`)
    // What the defect produces: verify-fail adopts V1, then two `infra`/gate attempts with no worker run,
    // then `blocked` with an `infra` escalation that blames infrastructure for a verifier's file name.
    const infra = t.attempts.filter((a) => a.outcome === 'infra')
    assert.deepEqual(infra, [], `no attempt is infra: the adopted check's held-out file must be writable by the gate (section 7.4 Decision)\n${why}`)
    assert.notEqual(t.status, 'blocked', `the task is not blocked\n${why}`)
    assert.ok(
      !repo.escalations().some((e) => e.status === 'open' && e.kind === 'infra'),
      `no infra escalation is opened for a verifier's file name\n${why}`,
    )
    assert.equal(t.status, 'accepted', `the task finishes: either the counterexample is invalid (objection) or the corrected attempt passes V1\n${why}`)
  })

  test('section 3 / 7.4: every file name reproduction accepts can be written by the gate', () => {
    const root = mkdtempSync(join(tmpdir(), 'jr3-'))
    try {
      const failures = []
      for (const name of ['probe\tedge.mjs', 'probe\nedge.mjs', 'probe\x01edge.mjs', 'probe\x7fedge.mjs', 'dir\x1b/probe.mjs']) {
        const checkout = join(root, `checkout-${failures.length}-${Math.random().toString(16).slice(2)}`)
        mkdirSync(checkout)
        if (agentPathProblem(name, { checkout }) !== null) continue // refused at validation: never adopted
        const source = join(root, `heldout-${Math.random().toString(16).slice(2)}`)
        mkdirSync(join(source, ...name.split('/').slice(0, -1)), { recursive: true })
        writeFileSync(join(source, ...name.split('/')), PROBE)
        const written = writeHeldoutFiles({ sourceDir: source, dir: checkout })
        if (!written.ok) failures.push(`${js(name)}: accepted by agentPathProblem, refused by writeHeldoutFiles (${written.problem})`)
      }
      assert.deepEqual(failures, [], 'a counterexample file adopted after reproduction must be writable into the gate checkout')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
