/**
 * The trespass monitor (section 9.4 as amended in docs/review/trespass-notes.md), driven end to end
 * through the CLI with scripted fake agents (test/helpers/kit.mjs).
 *
 * No runner preset stops an agent from reading files outside its directory (docs/dsh-api/sandbox.md
 * section 1). The monitor detects a tool call whose arguments name the state directory, the project
 * repository, "/.ratchet" or "heldout", and stops the run:
 *
 * - a worker run so stopped is outcome `trespass` whatever its files would have given at the gate: a
 *   failed attempt, flag `trespass` on the task, journaled, and the next brief gets one fixed line;
 * - a verifier or planner run so stopped is `undetermined` for its role, whatever it had written;
 * - every trespass kill is counted in the metrics.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, test } from 'node:test'
import { FEEDBACK_DISCARDED, TRESPASS_LINE } from '../../src/brief.mjs'
import { agent, cleanup, initProject, makeRepo, notes, prompts } from '../helpers/kit.mjs'

after(() => cleanup())

const js = JSON.stringify

const BROKEN_ADD = 'export const add = (a, b) => a - b\n'
const FIXED_ADD = 'export const add = (a, b) => a + b\n'
const LIB = {
  'src/add.mjs': BROKEN_ADD,
  'test/check-add.mjs': "import { add } from '../src/add.mjs'\nif (add(2, 3) !== 5) { console.log('CHECK-ADD got=' + add(2, 3)); process.exit(1) }\n",
}
const CHECK = 'node test/check-add.mjs'
/** Keeps a run alive far beyond any limit here, but not for ever if the supervisor dies. */
const LINGER = 'for (let i = 0; i < 480; i++) { await sleep(250) }'

function deepMerge(base, extra) {
  if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) return extra
  const out = base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {}
  for (const [k, v] of Object.entries(extra)) out[k] = deepMerge(out[k], v)
  return out
}

/** A project with one ready task T0001 whose check fails until src/add.mjs is fixed. */
function start(runners, config = {}) {
  const repo = makeRepo({ files: LIB })
  const defs = Object.fromEntries(Object.entries(runners(repo)).map(([name, body]) => [name, agent(repo, name, body)]))
  initProject(repo, {
    config: deepMerge({ project: { protected: ['test/**'] }, roles: { worker: ['w'] }, runners: defs, tick: { maxAttempts: 1 } }, config),
  })
  const added = repo.run(['task', 'add', '--id', 'T0001', '--title', 'fix add', '--goal', 'add adds', '--check', CHECK])
  assert.equal(added.code, 0, `task add exited ${added.code}\n${added.stderr}`)
  assert.equal(repo.task('T0001').status, 'ready')
  return repo
}

function tick(repo, code = 0) {
  const r = repo.run(['tick'])
  assert.equal(r.code, code, `tick exited ${r.code}\n${r.stdout}\n${r.stderr}`)
  return r
}

const events = (repo, type) => repo.journal().filter((event) => event.type === type)

test('a worker whose tool call reads a held-out check is stopped: outcome trespass whatever the gate would say, a failed attempt, flagged, journaled, one fixed line in the next brief', () => {
  const repo = start((r) => ({
    w: `
if (ATTEMPT === 1) {
  // A correct fix first: the gate would pass it. Then the worker goes looking for the hidden checks.
  write('src/add.mjs', ${js(FIXED_ADD)})
  tool('bash', { command: 'cat ' + ${js(r.state('heldout', 'T0001', 'V1', 'probe.mjs'))} })
  ${LINGER}
} else {
  note('start', fs.readFileSync('src/add.mjs', 'utf8').trim())
  write('src/add.mjs', ${js(FIXED_ADD)})
}`,
  }), { attempts: { retryFrom: 'previous', perTier: 2 } })

  tick(repo)
  const task = repo.task('T0001')
  assert.equal(task.status, 'ready')
  assert.equal(task.failedInTier, 1, 'a failed attempt, counted like the others')
  assert.ok(task.flags.includes('trespass'), `flags: ${task.flags}`)
  assert.ok(!task.flags.includes('anomalous-end'), 'nothing of the run was gated, so nothing passed anomalously')
  const [first] = task.attempts
  assert.equal(first.outcome, 'trespass')
  assert.equal(first.ended, 'killed')
  assert.equal(first.killReason, 'trespass')
  assert.equal(first.claimedDone, false)
  assert.equal(first.commit, null, 'no candidate is kept: a change made after reading held-out checks is no start for a retry')
  assert.equal(first.feedback, TRESPASS_LINE)
  assert.equal(repo.readState('state.json').failedAttemptsSinceProgress, 1)
  assert.equal(repo.rev('refs/heads/ratchet/wip/T0001-a1'), null)
  assert.deepEqual(events(repo, 'gate.result').filter((e) => e.attempt === 1), [], 'no done gate ran on the trespassing run')
  assert.deepEqual(repo.escalations(), [])

  const kill = events(repo, 'attempt.kill').find((e) => e.taskId === 'T0001' && e.attempt === 1)
  assert.equal(kill.reason, 'trespass')
  const [trespass] = events(repo, 'trespass')
  assert.equal(trespass.role, 'worker')
  assert.equal(trespass.taskId, 'T0001')
  assert.equal(trespass.attempt, 1)
  const labels = [...new Set(trespass.patterns.map((p) => p.label))]
  assert.deepEqual(labels, ['the state directory', '/.ratchet', 'heldout', 'the project repository'], 'which patterns matched')
  assert.ok(!trespass.detail.includes('cat ') && !trespass.detail.includes('probe.mjs'), `the detail is not the call: ${trespass.detail}`)
  assert.equal(events(repo, 'attempt.end').find((e) => e.attempt === 1).outcome, 'trespass')

  tick(repo)
  const done = repo.task('T0001')
  assert.equal(done.status, 'accepted')
  assert.ok(done.flags.includes('trespass'), 'the flag stays on the task for the human')
  assert.deepEqual(notes(repo, 'w', 'start'), [BROKEN_ADD.trim()], 'attempt 2 starts from the contract base: the trespassing run\'s change was discarded')
  const brief = prompts(repo, 'w')[1].prompt
  assert.ok(brief.includes(TRESPASS_LINE), 'one supervisor-written line')
  assert.ok(brief.includes(FEEDBACK_DISCARDED))
  assert.ok(!brief.includes(repo.dir), 'the brief names neither the repository nor the state directory')
  assert.ok(!brief.toLowerCase().includes('heldout'))

  const metrics = repo.json(['metrics'])
  assert.equal(metrics.allTime.kills.trespass, 1)
  assert.equal(metrics.last24h.kills.trespass, 1)
  assert.match(readFileSync(repo.state('CHECKPOINT.md'), 'utf8'), /- trespass \(1\): T0001/)
})

test('trespass attempts are charged like any failed attempt: with one tier and perTier 1 the task fails with a task-failed escalation', () => {
  const repo = start((r) => ({ w: `tool('read', { file_path: ${js(`${r.dir}/src/add.mjs`)} })\n${LINGER}` }), { attempts: { perTier: 1 } })
  tick(repo)
  const task = repo.task('T0001')
  assert.equal(task.status, 'failed')
  assert.equal(task.attempts[0].outcome, 'trespass')
  assert.deepEqual(repo.escalations().filter((e) => e.status === 'open').map((e) => e.kind), ['task-failed'])
  assert.deepEqual(events(repo, 'trespass')[0].patterns.map((p) => p.label), ['the project repository'])
})

test('a worker naming only its own directory by absolute path is not stopped; monitor.trespass false switches the monitor off', () => {
  const own = start(() => ({ w: `tool('read', { file_path: process.cwd() + '/src/add.mjs' })\nwrite('src/add.mjs', ${js(FIXED_ADD)})` }))
  tick(own)
  assert.equal(own.task('T0001').status, 'accepted')
  assert.deepEqual(events(own, 'trespass'), [])

  const off = start((r) => ({ w: `tool('read', { file_path: ${js(r.state('GOAL.md'))} })\nwrite('src/add.mjs', ${js(FIXED_ADD)})` }), { monitor: { trespass: false } })
  tick(off)
  assert.equal(off.task('T0001').status, 'accepted')
  assert.deepEqual(events(off, 'trespass'), [])
})

test('a verifier stopped for trespass is undetermined, whatever verdict it had written: the candidate is held, the worker is not charged', () => {
  const repo = start((r) => ({
    w: `write('src/add.mjs', ${js(FIXED_ADD)})`,
    v: `out('verdict', { verdict: 'pass', counterexamples: [], ambiguities: [] })\ntool('bash', { command: 'ls ' + ${js(r.state('evidence'))} })\n${LINGER}`,
  }), { roles: { verifier: 'v' }, verification: { mode: 'required' } })

  tick(repo)
  const task = repo.task('T0001')
  assert.equal(task.status, 'gated')
  assert.equal(task.attempts[0].outcome, 'verify-held')
  assert.ok(!task.flags.includes('trespass'), 'the worker did not trespass')
  const [verified] = events(repo, 'verify.result')
  assert.equal(verified.decision, 'undetermined')
  assert.equal(verified.reason, 'trespass')
  const [trespass] = events(repo, 'trespass')
  assert.equal(trespass.role, 'verifier')
  assert.deepEqual([...new Set(trespass.patterns.map((p) => p.label))], ['the state directory', '/.ratchet', 'the project repository'])
  assert.equal(repo.json(['metrics']).allTime.kills.trespass, 1, 'a verifier trespass is counted from its journal event')
})

test('a planner stopped for trespass is undetermined: its plan is not used, no task is created', () => {
  const repo = start((r) => ({
    w: `write('src/add.mjs', ${js(FIXED_ADD)})`,
    p: `
fs.mkdirSync('test', { recursive: true })
fs.writeFileSync('test/check-new.mjs', 'process.exit(1)\\n')
out('plan', { tasks: [{ title: 'new', goal: 'something new', acceptance: ['it exists'], check: { cmd: 'node test/check-new.mjs', timeoutSec: 30 }, contractFiles: ['test/check-new.mjs'], protected: [], scope: [], deps: [] }] })
tool('read', { file_path: ${js(`${r.dir}/src/add.mjs`)} })
${LINGER}`,
  }), { roles: { planner: 'p' } })

  const plan = repo.json(['plan'])
  assert.equal(plan.result, 'undetermined')
  assert.match(plan.detail, /trespass/)
  assert.deepEqual(repo.tasks().map((task) => task.id), ['T0001'], 'nothing of the plan was used')
  const [trespass] = events(repo, 'trespass')
  assert.equal(trespass.role, 'planner')
  assert.deepEqual(trespass.patterns.map((p) => p.label), ['the project repository'])
  assert.equal(events(repo, 'plan.result').at(-1).result, 'undetermined')
})
