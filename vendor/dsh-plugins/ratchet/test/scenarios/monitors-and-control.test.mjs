/**
 * Scenario tests: run monitors (9.4), the supervisor lock, sentinels and signals (9.1, 6.1), fault
 * injection and crash recovery (6.1, 7.5), the integrity manifest (9.6), journal rotation (5.4), the
 * tick window (9.2) and the exit codes of section 11.
 *
 * Written from docs/DESIGN.md alone. Every test builds its own repository, drives ratchet through the
 * CLI and asserts only on what the specification makes observable: the ledger, the journal,
 * state.json, git refs, escalations, sentinel files and exit codes.
 *
 * The project under test is deliberately tiny. Each task `<id>` owns `src/<id>.txt`, which starts as
 * "broken"; its check is `grep -qx fixed src/<id>.txt`, so it fails on the baseline and passes once a
 * worker has written "fixed". `test/**` is protected.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { agent, cleanup, initProject, makeRepo, notes, prompts, ratchetAsync, waitFor } from '../helpers/kit.mjs'

/** Backstop for tests that wait on a supervisor running in the background. */
const LONG = { timeout: 180_000 }

const supervisors = []

after(() => {
  for (const child of supervisors) child.kill('SIGKILL') // no-op for a process that already exited
  cleanup()
})

// ---------------------------------------------------------------------------------------------
// Fake worker bodies
// ---------------------------------------------------------------------------------------------

/** Make the task's check pass. */
const FIX = "write('src/' + TASK_ID + '.txt', 'fixed\\n')"

/** About 20 seconds of text with no tool calls and no file changes, then a normal end. */
const CHATTER = "for (let i = 0; i < 100; i++) { say('thinking ' + i); await sleep(200) }"

const releasePath = (repo) => join(repo.aux, 'release')
const release = (repo) => writeFileSync(releasePath(repo), 'go\n')

/** Record the pid, keep printing until the test calls release(repo), then fix the task. */
const held = (repo) => `
note('started', String(process.pid))
const giveUp = Date.now() + 100000
while (!fs.existsSync(${JSON.stringify(releasePath(repo))}) && Date.now() < giveUp) { say('working'); await sleep(100) }
${FIX}
`

/**
 * The first attempt records its pid, prints nothing and never ends on its own, so only a kill by the
 * supervisor (not a closed pipe) can make it go away. Later attempts fix the task.
 */
const HANGS_ON_FIRST_ATTEMPT = `
if (ATTEMPT === 1) {
  note('started', String(process.pid))
  const giveUp = Date.now() + 100000
  while (Date.now() < giveUp) await sleep(100)
}
${FIX}
`

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

function merge(base, extra) {
  if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) return extra
  const out = base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {}
  for (const [k, v] of Object.entries(extra)) out[k] = merge(out[k], v)
  return out
}

function expectExit(r, code) {
  const signal = r.signal ? ` (signal ${r.signal})` : ''
  assert.equal(r.code, code, `expected exit ${code}, got ${r.code}${signal}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`)
}

/**
 * A project with one worker runner `w` and one ready task per id.
 * `body` and `config` may be functions of the repository (for absolute paths outside it).
 */
function setup({
  body = FIX,
  config = {},
  ids = ['fix'],
  taskArgs = [],
  check = (id) => `grep -qx fixed src/${id}.txt`,
} = {}) {
  const files = { 'test/keep.txt': 'kept\n' }
  for (const id of ids) files[`src/${id}.txt`] = 'broken\n'
  const repo = makeRepo({ files })
  const runner = agent(repo, 'w', typeof body === 'function' ? body(repo) : body)
  const base = { project: { protected: ['test/**'] }, roles: { worker: ['w'] }, runners: { w: runner } }
  initProject(repo, { config: merge(base, typeof config === 'function' ? config(repo) : config) })
  ids.forEach((id, i) => {
    const r = repo.run([
      'task', 'add', '--id', id, '--title', `fix ${id}`, '--goal', `src/${id}.txt reads fixed`,
      '--check', check(id, repo), '--priority', String(10 * (i + 1)), ...taskArgs,
    ])
    expectExit(r, 0)
    assert.equal(repo.task(id).status, 'ready', `task ${id} should be admitted and ready`)
  })
  return repo
}

const journalOf = (repo, type) => repo.journal().filter((e) => e.type === type)
const outcomes = (repo, id) => repo.task(id).attempts.map((a) => a.outcome)
const stateOf = (repo) => repo.readState('state.json')
const openEscalations = (repo, kind) => repo.escalations().filter((e) => e.status === 'open' && e.kind === kind)
const elapsedMs = (attempt) => Date.parse(attempt.endedAt) - Date.parse(attempt.startedAt)

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

function killQuietly(pid) {
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // already gone
  }
}

async function eventually(fn, message, timeoutMs = 20_000) {
  try {
    return await waitFor(fn, { timeoutMs })
  } catch {
    return assert.fail(message)
  }
}

const gone = (pid, what) => eventually(() => !alive(pid), `${what} (pid ${pid}) is still running`, 15_000)

function readLock(repo) {
  try {
    return JSON.parse(readFileSync(repo.state('lock'), 'utf8'))
  } catch {
    return null
  }
}

function pgidOf(pid) {
  const r = spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' })
  return Number(r.stdout.trim())
}

/** sha256 of every file under the state directory, keyed by relative path. */
function snapshot(repo) {
  const out = {}
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const name = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(join(dir, entry.name), name)
      else if (entry.isFile()) out[name] = createHash('sha256').update(readFileSync(join(dir, entry.name))).digest('hex')
    }
  }
  walk(repo.state(), '')
  return out
}

/** Every string found anywhere inside a JSON value. */
function strings(value) {
  if (typeof value === 'string') return [value]
  if (value && typeof value === 'object') return Object.values(value).flatMap(strings)
  return []
}

/**
 * Start `ratchet tick` in the background and wait until the fake worker has recorded its pid with
 * note('started', pid). Returns the supervisor child, its exit promise and the worker's pid.
 */
async function startTick(repo) {
  const tick = ratchetAsync(repo, ['tick'])
  supervisors.push(tick.child)
  let exited = null
  tick.done.then((r) => {
    exited = r
  })
  await eventually(() => exited !== null || notes(repo, 'w', 'started').length > 0, 'the worker never started', 60_000)
  const started = notes(repo, 'w', 'started')
  if (started.length === 0) {
    assert.fail(`the tick exited (${exited.code}) before the worker started\nstdout: ${exited.stdout}\nstderr: ${exited.stderr}`)
  }
  return { child: tick.child, done: tick.done, workerPid: Number(started.at(-1)) }
}

/** The exit of a background supervisor, or a failure if it does not exit in time. */
async function exitOf(running, timeoutMs = 90_000) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      running.child.kill('SIGKILL')
      reject(new Error(`the supervisor did not exit within ${timeoutMs} ms`))
    }, timeoutMs)
  })
  try {
    return await Promise.race([running.done, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** Run a tick that is expected to kill itself at a fault point (section 6.1, fault injection). */
function crashTick(repo, point) {
  const r = repo.run(['tick'], { env: { RATCHET_TEST: '1', RATCHET_FAULT: point } })
  assert.equal(r.signal, 'SIGKILL', `a tick with RATCHET_FAULT=${point} kills itself with SIGKILL; got exit ${r.code}\nstderr: ${r.stderr}`)
  return r
}

/**
 * Section 9.4 and 5.4: a kill is recorded on the attempt and journaled as attempt.kill between the
 * attempt's start and end. Returns the attempt record.
 */
function assertKilled(repo, taskId, n, reason, { evidence = true } = {}) {
  const attempt = repo.task(taskId).attempts.find((a) => a.n === n)
  assert.ok(attempt, `attempt ${n} of ${taskId} is recorded`)
  assert.equal(attempt.killReason, reason)
  assert.equal(attempt.ended, 'killed')
  assert.equal(attempt.claimedDone, false, 'a killed run never claims completion')

  const journal = repo.journal()
  const mine = (e) => e.taskId === taskId && e.attempt === n
  const kills = journal.filter((e) => e.type === 'attempt.kill' && mine(e))
  assert.ok(kills.length >= 1, 'the kill is journaled as attempt.kill')
  for (const kill of kills) assert.equal(kill.reason, reason)
  const start = journal.find((e) => e.type === 'attempt.start' && mine(e))
  const end = journal.find((e) => e.type === 'attempt.end' && mine(e))
  assert.ok(start && end, 'attempt.start and attempt.end are journaled')
  assert.ok(start.seq < kills[0].seq && kills[0].seq < end.seq, 'attempt.kill lies between attempt.start and attempt.end')
  assert.equal(end.ended, 'killed')
  assert.equal(end.claimedDone, false)
  assert.equal(end.outcome, attempt.outcome)

  if (evidence) {
    assert.equal(attempt.evidence, `evidence/${taskId}/${n}`)
    const recorded = repo.readState('evidence', taskId, String(n), 'outcome.json')
    assert.equal(recorded.killReason, reason, 'outcome.json holds the attempt record')
    assert.equal(recorded.ended, 'killed')
  }
  return attempt
}

/** The task was accepted by a run that ended normally and no monitor fired. */
function assertAcceptedWithoutKill(repo, taskId) {
  assert.deepEqual(journalOf(repo, 'attempt.kill'), [])
  const task = repo.task(taskId)
  assert.equal(task.status, 'accepted')
  assert.deepEqual(task.attempts.map((a) => [a.ended, a.killReason, a.outcome]), [['normal', null, 'accepted']])
  assert.ok(!task.flags.includes('anomalous-end'))
  return task
}

/** Sections 6.1 step 3 and 9.6: the tick halted on an integrity violation naming `suffix`. */
function assertIntegrityHalt(repo, suffix) {
  assert.ok(existsSync(repo.state('HALT')), 'HALT is created')
  const violations = journalOf(repo, 'integrity.violation')
  assert.equal(violations.length, 1)
  assert.ok(Array.isArray(violations[0].paths), 'integrity.violation carries paths')
  assert.ok(
    violations[0].paths.some((p) => String(p).endsWith(suffix)),
    `integrity.violation names ${suffix}; got ${JSON.stringify(violations[0].paths)}`,
  )
  const open = openEscalations(repo, 'integrity')
  assert.equal(open.length, 1, 'one integrity escalation is open')
  assert.ok(journalOf(repo, 'escalation.open').some((e) => e.kind === 'integrity' && e.id === open[0].id))
  const status = repo.status()
  assert.ok(status.halted, 'status reports the halt')
  assert.ok(status.escalations.includes(open[0].id))
}

/** Section 7.5 invariant for an accepted task. */
function assertAcceptedInvariant(repo, taskId) {
  const task = repo.task(taskId)
  assert.equal(task.status, 'accepted')
  const tip = repo.rev('ratchet/integration')
  assert.equal(repo.tryGit('merge-base', '--is-ancestor', task.accepted.commit, tip).code, 0, 'accepted.commit is an ancestor of the integration tip')
  const receipt = repo.readState(task.accepted.receipt)
  assert.equal(receipt.result, 'pass')
  assert.equal(receipt.tree, repo.git('rev-parse', `${task.accepted.commit}^{tree}`))
  assert.equal(task.accepted.tree, receipt.tree)
  assert.equal(repo.rev(`ratchet/task/${taskId}`), task.accepted.commit)
}

// ---------------------------------------------------------------------------------------------
// 9.4 Run monitors
// ---------------------------------------------------------------------------------------------

test('9.4 loop: the identicalCallKillAt-th identical tool call kills the worker with reason loop', () => {
  const repo = setup({
    // Exactly three identical calls, then only text: if the third call does not kill, the run ends normally.
    body: `
await sleep(500)
for (let i = 0; i < 3; i++) { tool('read', { file_path: 'src/fix.txt', limit: 20 }); await sleep(50) }
${CHATTER}
`,
    config: { monitor: { identicalCallKillAt: 3 }, tick: { maxAttempts: 1 } },
  })
  expectExit(repo.run(['tick']), 0)
  const attempt = assertKilled(repo, 'fix', 1, 'loop')
  // The outcome is still decided by the gate: nothing was changed.
  assert.equal(attempt.outcome, 'no-change')
})

test('9.4 loop: fewer than identicalCallKillAt identical calls do not kill the worker', () => {
  const repo = setup({
    body: `
for (let i = 0; i < 3; i++) { tool('read', { file_path: 'src/fix.txt', limit: 20 }); await sleep(300) }
${FIX}
`,
    config: { monitor: { identicalCallKillAt: 4 } },
  })
  expectExit(repo.run(['tick']), 0)
  assertAcceptedWithoutKill(repo, 'fix')
})

test('9.4 loop: calls to the same tool with different arguments are not identical calls', () => {
  const repo = setup({
    body: `
for (const part of ['a', 'b', 'c', 'd', 'e', 'f']) { tool('read', { file_path: 'src/fix.txt', section: part }); await sleep(200) }
${FIX}
`,
    config: { monitor: { identicalCallKillAt: 3 } },
  })
  expectExit(repo.run(['tick']), 0)
  assertAcceptedWithoutKill(repo, 'fix')
})

test('9.4 loop: calls are compared by canonical JSON, so argument key order does not matter', () => {
  const repo = setup({
    body: `
await sleep(500)
tool('search', { pattern: 'fixed', path: 'src', options: { depth: 2, hidden: false } })
await sleep(50)
tool('search', { path: 'src', options: { hidden: false, depth: 2 }, pattern: 'fixed' })
await sleep(50)
tool('search', { options: { depth: 2, hidden: false }, pattern: 'fixed', path: 'src' })
${CHATTER}
`,
    config: { monitor: { identicalCallKillAt: 3 }, tick: { maxAttempts: 1 } },
  })
  expectExit(repo.run(['tick']), 0)
  assertKilled(repo, 'fix', 1, 'loop')
})

test('9.4 loop: repeating a call is not a loop when the worker changes files between repeats', () => {
  const repo = setup({
    // Four identical calls (more than identicalCallKillAt), each followed by a content change and a
    // pause long enough for any polling monitor to see the new content hash.
    body: `
for (let i = 0; i < 4; i++) {
  tool('read', { file_path: 'src/fix.txt', limit: 20 })
  fs.writeFileSync('src/progress.txt', 'step ' + i + '\\n')
  await sleep(1500)
}
${FIX}
`,
    config: { monitor: { identicalCallKillAt: 3 } },
  })
  expectExit(repo.run(['tick']), 0)
  assertAcceptedWithoutKill(repo, 'fix')
})

test('9.4 error-loop: the identicalErrorKillAt-th tool error with the same signature kills the worker with reason error-loop', () => {
  const repo = setup({
    // The arguments differ every time, so only the error signature repeats.
    body: `
await sleep(500)
for (const step of ['a', 'b', 'c']) { tool('bash', { command: 'make build-' + step }, { error: 'cannot find module left-pad' }); await sleep(50) }
${CHATTER}
`,
    config: { monitor: { identicalErrorKillAt: 3 }, tick: { maxAttempts: 1 } },
  })
  expectExit(repo.run(['tick']), 0)
  const attempt = assertKilled(repo, 'fix', 1, 'error-loop')
  assert.equal(attempt.outcome, 'no-change')
})

test('9.4 error-loop: the signature collapses digits and the errors need not be consecutive', () => {
  const repo = setup({
    // The three errors differ only in digits; a successful, different call separates them.
    body: `
const errors = ['exit status 101 (pid 4411)', 'exit status 202 (pid 5522)', 'exit status 303 (pid 6633)']
const steps = ['a', 'b', 'c']
await sleep(500)
for (let i = 0; i < 3; i++) {
  tool('bash', { command: 'make build-' + steps[i] }, { error: errors[i] })
  tool('read', { file_path: 'notes-' + steps[i] + '.md' })
  await sleep(50)
}
${CHATTER}
`,
    config: { monitor: { identicalErrorKillAt: 3 }, tick: { maxAttempts: 1 } },
  })
  expectExit(repo.run(['tick']), 0)
  assertKilled(repo, 'fix', 1, 'error-loop')
})

test('9.4 error-loop: only the first 200 characters of the error text are part of the signature', () => {
  const repo = setup({
    // The three errors share their first 200 characters and differ after them.
    body: `
const head = 'E'.repeat(200)
await sleep(500)
for (const step of ['a', 'b', 'c']) { tool('bash', { command: 'make build-' + step }, { error: head + ' tail ' + step }); await sleep(50) }
${CHATTER}
`,
    config: { monitor: { identicalErrorKillAt: 3 }, tick: { maxAttempts: 1 } },
  })
  expectExit(repo.run(['tick']), 0)
  assertKilled(repo, 'fix', 1, 'error-loop')
})

test('9.4 error-loop: errors with different signatures are not counted together', () => {
  const repo = setup({
    body: `
for (const what of ['alpha', 'beta', 'gamma', 'delta']) { tool('bash', { command: 'make ' + what }, { error: what + ' is missing' }); await sleep(200) }
${FIX}
`,
    config: { monitor: { identicalErrorKillAt: 3 } },
  })
  expectExit(repo.run(['tick']), 0)
  assertAcceptedWithoutKill(repo, 'fix')
})

test('9.4 stall: a worker whose working directory content does not change for stallSeconds is killed with reason stall', () => {
  const repo = setup({
    // One tool call, then text only: never silent, never the same call twice, and nothing changes.
    body: `
tool('list', { path: '.' })
${CHATTER}
`,
    config: { monitor: { stallSeconds: 2 }, tick: { maxAttempts: 1 } },
  })
  expectExit(repo.run(['tick']), 0)
  const attempt = assertKilled(repo, 'fix', 1, 'stall')
  assert.equal(attempt.outcome, 'no-change')
})

test('9.4 stall: a worker that keeps changing file contents is not stalled', () => {
  const repo = setup({
    // Six seconds of work against a three-second stall limit, with a content change every half second.
    body: `
for (let i = 0; i < 12; i++) { fs.writeFileSync('src/progress.txt', 'step ' + i + '\\n'); say('step ' + i); await sleep(500) }
${FIX}
`,
    config: { monitor: { stallSeconds: 3 } },
  })
  expectExit(repo.run(['tick']), 0)
  assertAcceptedWithoutKill(repo, 'fix')
})

test('9.4 silence: a worker that prints nothing for the silence limit is killed with reason silence', () => {
  // For a worker the limit is the larger of silenceSeconds and the check timeouts plus the kill grace:
  // max(4, 3 + 1) = 4 seconds here, whichever term an implementation uses.
  const repo = setup({
    // One completed tool call, then thirty seconds without a byte on stdout or stderr.
    body: `
tool('list', { path: '.' })
await sleep(30000)
`,
    config: { monitor: { silenceSeconds: 4 }, tick: { maxAttempts: 1 } },
    taskArgs: ['--timeout', '3'],
  })
  assert.equal(repo.task('fix').check.timeoutSec, 3)
  expectExit(repo.run(['tick']), 0)
  const attempt = assertKilled(repo, 'fix', 1, 'silence')
  assert.equal(attempt.outcome, 'no-change')
  assert.ok(elapsedMs(attempt) >= 3000, `killed for silence after only ${elapsedMs(attempt)} ms`)
})

test('9.4 silence: time during which a tool call is outstanding does not count as silence', () => {
  const repo = setup({
    // Nine silent seconds against a four-second limit, all of them inside one outstanding tool call.
    body: `
emit({ type: 'tool_call', callId: 'slow_1', tool: 'bash', input: { command: 'make everything' } })
await sleep(9000)
emit({ type: 'tool_result', callId: 'slow_1', status: 'completed', result: 'ok' })
${FIX}
`,
    config: { monitor: { silenceSeconds: 4 } },
    taskArgs: ['--timeout', '3'],
  })
  expectExit(repo.run(['tick']), 0)
  assertAcceptedWithoutKill(repo, 'fix')
})

test('9.4 timeout: a worker still running after limits.attemptSeconds is killed with reason timeout', () => {
  const repo = setup({
    // Busy the whole time (prints and changes a file), so no other monitor applies.
    body: "for (let i = 0; i < 100; i++) { fs.writeFileSync('src/progress.txt', 'step ' + i + '\\n'); say('step ' + i); await sleep(300) }",
    config: { limits: { attemptSeconds: 3 }, tick: { maxAttempts: 1 } },
  })
  expectExit(repo.run(['tick']), 0)
  const attempt = assertKilled(repo, 'fix', 1, 'timeout')
  assert.ok(elapsedMs(attempt) >= 2000, `killed for timeout after only ${elapsedMs(attempt)} ms`)
  // Its file changes are still gated: the check fails on what it left behind.
  assert.equal(attempt.outcome, 'gate-fail')
})

test('9.4 and 6.3: a killed run whose change passes the gate is accepted with the kill recorded and flag anomalous-end', () => {
  const repo = setup({
    body: `
${FIX}
for (let i = 0; i < 100; i++) { say('polishing ' + i); await sleep(300) }
`,
    config: { limits: { attemptSeconds: 3 } },
  })
  expectExit(repo.run(['tick']), 0)
  const attempt = assertKilled(repo, 'fix', 1, 'timeout')
  assert.equal(attempt.outcome, 'accepted')
  const task = repo.task('fix')
  assert.equal(task.status, 'accepted')
  assert.ok(task.flags.includes('anomalous-end'))
})

test('9.4 kill: a worker that ignores SIGTERM is gone after the kill grace', async () => {
  const repo = setup({
    // Goes quiet once asked to stop, so only SIGKILL (not a closed pipe) can end it.
    body: `
let asked = false
process.on('SIGTERM', () => { asked = true })
note('started', String(process.pid))
const giveUp = Date.now() + 60000
while (Date.now() < giveUp) { if (!asked) tool('read', { file_path: 'src/fix.txt' }); await sleep(100) }
`,
    config: { monitor: { identicalCallKillAt: 3 }, tick: { maxAttempts: 1 } },
  })
  const r = repo.run(['tick'])
  const pid = Number(notes(repo, 'w', 'started')[0])
  try {
    expectExit(r, 0)
    assertKilled(repo, 'fix', 1, 'loop')
    await gone(pid, 'the worker that ignored SIGTERM')
  } finally {
    if (pid) killQuietly(pid)
  }
})

// ---------------------------------------------------------------------------------------------
// 9.1 and 6.1: lock, lease, sentinels, signals
// ---------------------------------------------------------------------------------------------

test('9.1 lock: while an attempt runs the lock names the supervisor and the worker process group, and the lease carries its token', LONG, async () => {
  const repo = setup({ body: held })
  const running = await startTick(repo)
  let first
  try {
    const lock = await eventually(() => readLock(repo), 'no readable lock while a tick is running')
    assert.equal(lock.pid, running.child.pid, 'lock.pid is the supervisor process')
    assert.equal(typeof lock.token, 'string')
    assert.ok(lock.token.length > 0)
    for (const key of ['pidStartedAt', 'host', 'startedAt', 'heartbeatAt']) {
      assert.ok(lock[key] !== undefined && lock[key] !== null, `lock.${key} is present`)
    }
    assert.ok(Array.isArray(lock.children))

    const group = pgidOf(running.workerPid)
    assert.notEqual(group, pgidOf(running.child.pid), 'the worker runs in its own process group (section 3)')
    await eventually(
      () => (readLock(repo)?.children ?? []).map(Number).includes(group),
      `lock.children does not list the worker's process group ${group}`,
    )

    const task = repo.task('fix')
    assert.equal(task.status, 'running')
    assert.equal(task.lease.lockToken, lock.token)
    assert.equal(task.lease.attempt, 1)
    assert.ok(task.lease.startedAt)

    await eventually(() => {
      const now = readLock(repo)
      return now && now.heartbeatAt !== lock.heartbeatAt
    }, 'the lock heartbeat was not refreshed')
  } finally {
    release(repo)
    first = await exitOf(running)
  }
  expectExit(first, 0)
  assert.ok(!existsSync(repo.state('lock')), 'the lock is released at Close')
  const task = repo.task('fix')
  assert.equal(task.status, 'accepted')
  assert.equal(task.lease, null)
})

test('6.1 step 1: a second tick while one is running exits 0 and journals lock.busy', LONG, async () => {
  const repo = setup({ body: held })
  const running = await startTick(repo)
  let first
  try {
    const lock = await eventually(() => readLock(repo), 'no readable lock while a tick is running')
    const second = repo.run(['tick'])
    expectExit(second, 0)
    assert.equal(running.child.exitCode, null, 'the first tick is still running')
    const busy = journalOf(repo, 'lock.busy')
    assert.equal(busy.length, 1)
    assert.equal(busy[0].holderPid, lock.pid)
    assert.equal(busy[0].holderPid, running.child.pid)
    assert.equal(prompts(repo, 'w').length, 1, 'the busy tick started no runner')
    assert.equal(journalOf(repo, 'attempt.start').length, 1)
  } finally {
    release(repo)
    first = await exitOf(running)
  }
  // The running tick is not disturbed, and the busy tick did not count as a tick.
  expectExit(first, 0)
  assert.equal(repo.task('fix').status, 'accepted')
  assert.equal(stateOf(repo).tick, 1)
  assert.deepEqual(journalOf(repo, 'integrity.violation'), [])
})

test('9.1 stale lock: the lock of a killed supervisor is replaced, its recorded children are killed and its attempt is recorded as crashed', LONG, async () => {
  const repo = setup({ body: HANGS_ON_FIRST_ATTEMPT })
  const running = await startTick(repo)
  try {
    const stale = await eventually(() => readLock(repo), 'no readable lock while a tick is running')
    running.child.kill('SIGKILL')
    await exitOf(running)
    assert.ok(existsSync(repo.state('lock')), 'a killed supervisor leaves its lock behind')

    const r = repo.run(['tick'])
    expectExit(r, 0)
    assert.deepEqual(journalOf(repo, 'lock.busy'), [], 'a lock held by a dead process is not busy')
    await gone(running.workerPid, 'the worker of the dead supervisor')

    const recovered = journalOf(repo, 'recover.crash')
    assert.equal(recovered.length, 1)
    assert.equal(recovered[0].taskId, 'fix')
    assert.equal(recovered[0].attempt, 1)
    assert.deepEqual(outcomes(repo, 'fix'), ['crashed', 'accepted'])
    assert.equal(repo.task('fix').status, 'accepted')
    assert.equal(stateOf(repo).tick, 2)
    const lock = readLock(repo)
    assert.ok(lock === null || lock.token !== stale.token, 'the stale lock is gone')
    assert.ok(!existsSync(repo.state('lock')), 'the replacing tick released its own lock')
  } finally {
    killQuietly(running.workerPid)
  }
})

test('6.1 step 2: PAUSE makes tick exit 2 and journal tick.skipped with reason pause', () => {
  const repo = setup()
  expectExit(repo.run(['pause']), 0)
  assert.ok(existsSync(repo.state('PAUSE')), 'pause creates the PAUSE sentinel')
  assert.ok(repo.status().paused, 'status reports paused')

  expectExit(repo.run(['tick']), 2)
  const skipped = journalOf(repo, 'tick.skipped')
  assert.equal(skipped.length, 1)
  assert.equal(skipped[0].reason, 'pause')
  assert.deepEqual(journalOf(repo, 'attempt.start'), [])
  assert.equal(prompts(repo, 'w').length, 0)
  const task = repo.task('fix')
  assert.equal(task.status, 'ready')
  assert.deepEqual(task.attempts, [])

  expectExit(repo.run(['resume']), 0)
  assert.ok(!existsSync(repo.state('PAUSE')), 'resume removes the PAUSE sentinel')
  expectExit(repo.run(['tick']), 0)
  assert.equal(repo.task('fix').status, 'accepted')
})

test('6.1 step 2: HALT makes tick exit 2 and journal tick.skipped with reason halt', () => {
  const repo = setup()
  expectExit(repo.run(['halt', 'maintenance window']), 0)
  assert.ok(existsSync(repo.state('HALT')), 'halt creates the HALT sentinel')
  assert.ok(repo.status().halted, 'status reports halted')

  expectExit(repo.run(['tick']), 2)
  const skipped = journalOf(repo, 'tick.skipped')
  assert.equal(skipped.length, 1)
  assert.equal(skipped[0].reason, 'halt')
  assert.deepEqual(journalOf(repo, 'attempt.start'), [])
  assert.equal(prompts(repo, 'w').length, 0)
  assert.equal(repo.task('fix').status, 'ready')

  expectExit(repo.run(['unhalt']), 0)
  assert.ok(!existsSync(repo.state('HALT')), 'unhalt removes the HALT sentinel')
  expectExit(repo.run(['tick']), 0)
  assert.equal(repo.task('fix').status, 'accepted')
})

test('6.1 step 1 and 5.3: a tick skipped by a sentinel still took the lock and incremented state.tick', () => {
  // Every skipped tick reports with period 0 (FLOW.md F17.4), as before FL-17; the default (one report a
  // period) is tested in keep-running.test.mjs.
  const repo = setup({ config: () => ({ notify: { cmd: '', haltRepeatMinutes: 0 } }) })
  expectExit(repo.run(['pause']), 0)
  expectExit(repo.run(['tick']), 2)
  assert.equal(stateOf(repo).tick, 1)
  expectExit(repo.run(['tick']), 2)
  assert.equal(stateOf(repo).tick, 2)
  assert.equal(journalOf(repo, 'tick.skipped').length, 2)
  assert.ok(!existsSync(repo.state('lock')), 'a skipped tick does not keep the lock')
})

/** A notify.cmd that leaves one line per run in a log outside the repository. */
const notifyLog = (repo) => join(repo.aux, 'notify.log')
const notifyConfig = (repo) => ({ notify: { cmd: `echo "notified $RATCHET_EVENT" >> "${notifyLog(repo)}"` } })
const notifications = (repo) => (existsSync(notifyLog(repo)) ? readFileSync(notifyLog(repo), 'utf8').split('\n').filter(Boolean) : [])
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('6.1 step 2: a sentinel that no journaled human.action or halt explains runs notify.cmd once', async () => {
  const repo = setup({ config: notifyConfig })
  writeFileSync(repo.state('PAUSE'), '') // created by hand, not by `ratchet pause`
  expectExit(repo.run(['tick']), 2)
  assert.equal(journalOf(repo, 'tick.skipped')[0].reason, 'pause')
  await eventually(() => notifications(repo).length > 0, 'the first tick that found the unexplained sentinel did not notify', 10_000)

  expectExit(repo.run(['tick']), 2)
  await pause(1000) // in case notify.cmd is not waited for
  assert.equal(notifications(repo).length, 1, 'notify.cmd runs once, not on every skipped tick')
})

test('6.1 step 2: a sentinel created by `ratchet pause` is explained and does not run notify.cmd', async () => {
  const repo = setup({ config: notifyConfig })
  expectExit(repo.run(['pause']), 0)
  expectExit(repo.run(['tick']), 2)
  assert.equal(journalOf(repo, 'tick.skipped')[0].reason, 'pause')
  await pause(1000) // in case notify.cmd is not waited for
  assert.deepEqual(notifications(repo), [], 'notify.cmd ran for a sentinel that `ratchet pause` explains')
})

test('11 locking: pause and resume issued while a tick is running return at once without the lock', LONG, async () => {
  const repo = setup({ body: held })
  const running = await startTick(repo)
  let first
  try {
    let t0 = Date.now()
    const paused = repo.run(['pause'])
    assert.ok(Date.now() - t0 < 15_000, 'pause waited instead of returning at once')
    expectExit(paused, 0)
    assert.ok(existsSync(repo.state('PAUSE')))
    assert.equal(running.child.exitCode, null, 'the tick is still running')

    t0 = Date.now()
    const resumed = repo.run(['resume'])
    assert.ok(Date.now() - t0 < 15_000, 'resume waited instead of returning at once')
    expectExit(resumed, 0)
    assert.ok(!existsSync(repo.state('PAUSE')))
    assert.equal(running.child.exitCode, null, 'the tick is still running')
    assert.equal(readLock(repo)?.pid, running.child.pid, 'the running tick still holds the lock')
  } finally {
    release(repo)
    first = await exitOf(running)
  }
  expectExit(first, 0)
  assert.equal(repo.task('fix').status, 'accepted')
  assert.deepEqual(journalOf(repo, 'integrity.violation'), [])
})

test('11 locking: halt issued while a tick is running returns at once without the lock', LONG, async () => {
  const repo = setup({ body: held })
  const running = await startTick(repo)
  try {
    const t0 = Date.now()
    const halted = repo.run(['halt', 'stop for maintenance'])
    // A command that needed the lock would wait for it (30 s by default) and then exit 3.
    assert.ok(Date.now() - t0 < 15_000, 'halt waited instead of returning at once')
    expectExit(halted, 0)
    assert.ok(existsSync(repo.state('HALT')))
  } finally {
    release(repo)
    await exitOf(running)
  }
})

test('11 exit 3 (lock busy): a state-changing command that cannot get the lock within --wait exits 3 naming the holder and changes nothing', LONG, async () => {
  const repo = setup({ body: held })
  const running = await startTick(repo)
  let first
  try {
    const r = repo.run([
      'task', 'add', '--id', 'late', '--title', 'late', '--goal', 'added while a tick holds the lock',
      '--check', 'grep -qx fixed src/fix.txt', '--wait', '1',
    ])
    expectExit(r, 3)
    assert.equal(running.child.exitCode, null, 'the tick is still running')
    assert.ok(`${r.stderr}${r.stdout}`.includes(String(running.child.pid)), 'the refusal names the holder')
    assert.deepEqual(repo.tasks().map((t) => t.id), ['fix'])
  } finally {
    release(repo)
    first = await exitOf(running)
  }
  expectExit(first, 0)
  assert.deepEqual(repo.tasks().map((t) => t.id), ['fix'])
})

test('6.1 sentinels during a tick: HALT kills the running worker (killReason halt, outcome aborted) and the tick exits 2', LONG, async () => {
  const repo = setup({ body: HANGS_ON_FIRST_ATTEMPT })
  const running = await startTick(repo)
  try {
    expectExit(repo.run(['halt', 'operator stop']), 0)
    const r = await exitOf(running)
    expectExit(r, 2)
    await gone(running.workerPid, 'the halted worker')

    const attempt = assertKilled(repo, 'fix', 1, 'halt', { evidence: false })
    assert.equal(attempt.outcome, 'aborted')
    const task = repo.task('fix')
    assert.deepEqual(task.attempts.map((a) => a.outcome), ['aborted'])
    assert.equal(task.status, 'ready', 'an aborted task returns to ready')
    assert.equal(task.failedInTier, 0, 'an aborted attempt is not charged')
    assert.equal(task.lease, null)
    assert.ok(existsSync(repo.state('HALT')))

    // Still halted; after unhalt the task simply runs again, with nothing to recover.
    expectExit(repo.run(['tick']), 2)
    expectExit(repo.run(['unhalt']), 0)
    expectExit(repo.run(['tick']), 0)
    assert.deepEqual(outcomes(repo, 'fix'), ['aborted', 'accepted'])
    assert.deepEqual(journalOf(repo, 'recover.crash'), [])
  } finally {
    killQuietly(running.workerPid)
  }
})

test('6.1 sentinels during a tick: PAUSE lets the running attempt finish and starts no new one', LONG, async () => {
  const repo = setup({
    ids: ['a', 'b'],
    body: (repo) => `
note('ran', TASK_ID)
if (TASK_ID === 'a') {
  note('started', String(process.pid))
  const giveUp = Date.now() + 100000
  while (!fs.existsSync(${JSON.stringify(releasePath(repo))}) && Date.now() < giveUp) { say('working'); await sleep(100) }
}
${FIX}
`,
  })
  const running = await startTick(repo)
  let first
  try {
    expectExit(repo.run(['pause']), 0)
  } finally {
    release(repo)
    first = await exitOf(running)
  }
  // The spec does not give the exit code of a tick that was paused part-way: ran (0) or paused (2).
  assert.ok([0, 2].includes(first.code), `expected exit 0 or 2, got ${first.code}\nstderr: ${first.stderr}`)

  const a = repo.task('a')
  assert.equal(a.status, 'accepted')
  assert.deepEqual(a.attempts.map((x) => [x.ended, x.killReason, x.outcome]), [['normal', null, 'accepted']])
  const b = repo.task('b')
  assert.equal(b.status, 'ready')
  assert.deepEqual(b.attempts, [])
  assert.equal(journalOf(repo, 'attempt.start').length, 1)
  assert.deepEqual(notes(repo, 'w', 'ran'), ['a'])
  assert.deepEqual(journalOf(repo, 'attempt.kill'), [])

  // Still paused; after resume the second task runs.
  expectExit(repo.run(['tick']), 2)
  expectExit(repo.run(['resume']), 0)
  expectExit(repo.run(['tick']), 0)
  assert.equal(repo.task('b').status, 'accepted')
})

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  test(`6.1 signals: ${signal} to the supervisor gives exit 5, outcome aborted, a released lock and no worker process`, LONG, async () => {
    const repo = setup({ body: HANGS_ON_FIRST_ATTEMPT })
    const running = await startTick(repo)
    try {
      running.child.kill(signal)
      const r = await exitOf(running)
      expectExit(r, 5)
      await gone(running.workerPid, 'the worker of the interrupted supervisor')
      assert.ok(!existsSync(repo.state('lock')), 'the lock is released')

      const task = repo.task('fix')
      assert.deepEqual(task.attempts.map((a) => [a.n, a.outcome]), [[1, 'aborted']])
      assert.equal(task.status, 'ready', 'an aborted task returns to ready')
      assert.equal(task.failedInTier, 0, 'an aborted attempt is not charged')
      assert.equal(task.lease, null)
      const ends = journalOf(repo, 'attempt.end')
      assert.equal(ends.length, 1)
      assert.equal(ends[0].taskId, 'fix')
      assert.equal(ends[0].attempt, 1)
      assert.equal(ends[0].outcome, 'aborted')

      // The next tick finds nothing to recover and simply runs the task again.
      expectExit(repo.run(['tick']), 0)
      assert.deepEqual(outcomes(repo, 'fix'), ['aborted', 'accepted'])
      assert.deepEqual(journalOf(repo, 'recover.crash'), [])
      assert.deepEqual(journalOf(repo, 'lock.busy'), [])
    } finally {
      killQuietly(running.workerPid)
    }
  })
}

// ---------------------------------------------------------------------------------------------
// 6.1 step 6: idle ticks
// ---------------------------------------------------------------------------------------------

/** Setup, regression, notify and check commands that each leave a line in a log outside the repository. */
const loggedCommands = {
  config: (repo) => {
    const log = join(repo.aux, 'commands.log')
    return {
      project: {
        setup: { cmd: `echo setup >> "${log}"` },
        regression: { cmd: `echo regression >> "${log}"` },
      },
      notify: { cmd: `echo notify >> "${log}"` },
    }
  },
  check: (id, repo) => `echo check >> "${join(repo.aux, 'commands.log')}"; grep -qx fixed src/${id}.txt`,
}

test('6.1 step 6: a tick with nothing due journals tick.idle, exits 0 and starts no runner and no configured command', () => {
  const repo = setup({ ...loggedCommands })
  const log = join(repo.aux, 'commands.log')

  // The first tick has work: it runs the commands and the worker, and closes with tick.end.
  expectExit(repo.run(['tick']), 0)
  assert.equal(repo.task('fix').status, 'accepted')
  assert.deepEqual(journalOf(repo, 'tick.idle'), [])
  assert.deepEqual(journalOf(repo, 'tick.end').map((e) => e.tick), [1])
  const logged = readFileSync(log, 'utf8')
  assert.ok(logged.includes('setup') && logged.includes('check'), 'the working tick ran the configured commands')
  assert.equal(prompts(repo, 'w').length, 1)

  // The next two have none.
  expectExit(repo.run(['tick']), 0)
  expectExit(repo.run(['tick']), 0)
  assert.deepEqual(journalOf(repo, 'tick.idle').map((e) => e.tick), [2, 3])
  assert.equal(readFileSync(log, 'utf8'), logged, 'an idle tick started a configured command')
  assert.equal(prompts(repo, 'w').length, 1, 'an idle tick started a runner')
  assert.equal(journalOf(repo, 'attempt.start').length, 1)
  assert.ok(existsSync(repo.state('CHECKPOINT.md')), 'an idle tick writes the checkpoint')
  assert.ok(!existsSync(repo.state('lock')), 'an idle tick releases the lock')
})

test('6.1 step 6: a tick on a project without tasks is idle', () => {
  const repo = setup({ ...loggedCommands, ids: [] })
  expectExit(repo.run(['tick']), 0)
  const idle = journalOf(repo, 'tick.idle')
  assert.equal(idle.length, 1)
  assert.equal(idle[0].tick, 1)
  assert.ok(!existsSync(join(repo.aux, 'commands.log')), 'an idle tick started a configured command')
  assert.equal(prompts(repo, 'w').length, 0)
  assert.ok(existsSync(repo.state('CHECKPOINT.md')))
})

// ---------------------------------------------------------------------------------------------
// 6.1 fault injection and recovery
// ---------------------------------------------------------------------------------------------

test('6.1 fault after-lease: the supervisor dies holding a lease; the next tick records crashed, returns the task to ready and does not charge it', () => {
  // perTier 1 with a single tier: a charged attempt would make the task failed.
  const repo = setup({ config: { attempts: { perTier: 1 } } })
  crashTick(repo, 'after-lease')
  const leased = repo.task('fix')
  assert.equal(leased.status, 'running')
  assert.ok(leased.lease, 'the dead supervisor left its lease on the task')
  assert.equal(leased.lease.attempt, 1)
  assert.equal(prompts(repo, 'w').length, 0, 'no worker ran before the fault')

  expectExit(repo.run(['tick']), 0)
  const journal = repo.journal()
  const recovered = journal.filter((e) => e.type === 'recover.crash')
  assert.equal(recovered.length, 1)
  assert.equal(recovered[0].taskId, 'fix')
  assert.equal(recovered[0].attempt, 1)
  const back = journal.find((e) => e.type === 'task.status' && e.taskId === 'fix' && e.from === 'running' && e.to === 'ready')
  assert.ok(back, 'the task returned from running to ready')
  const restart = journal.find((e) => e.type === 'attempt.start' && e.taskId === 'fix' && e.attempt === 2)
  assert.ok(restart, 'the recovered task was dispatched again as attempt 2')
  assert.ok(recovered[0].seq < restart.seq)

  const task = repo.task('fix')
  assert.deepEqual(task.attempts.map((a) => [a.n, a.outcome]), [[1, 'crashed'], [2, 'accepted']])
  assert.equal(task.status, 'accepted')
  assert.equal(task.tier, 0)
  assert.equal(task.failedInTier, 0)
  assert.equal(prompts(repo, 'w').length, 1)
  assert.equal(stateOf(repo).consecutiveCrashes, 0, 'a tick that reaches Close resets the counter')
})

/** Three supervisors die holding a lease; the fourth tick recovers the third crash in a row. */
function crashLoop(repo) {
  crashTick(repo, 'after-lease') // dies holding attempt 1
  if (existsSync(repo.state('state.json'))) assert.equal(stateOf(repo).consecutiveCrashes, 0)
  crashTick(repo, 'after-lease') // recovers attempt 1, dies holding attempt 2
  assert.equal(stateOf(repo).consecutiveCrashes, 1)
  crashTick(repo, 'after-lease') // recovers attempt 2, dies holding attempt 3
  assert.equal(stateOf(repo).consecutiveCrashes, 2)
  assert.ok(!existsSync(repo.state('HALT')))
  return repo.run(['tick']) // recovers attempt 3
}

test('6.1 step 4: three consecutive ticks that recover a crash create HALT with a crash-loop escalation', () => {
  const repo = setup()
  const r = crashLoop(repo)
  expectExit(r, 2)
  assert.ok(existsSync(repo.state('HALT')), 'HALT is created')
  assert.equal(stateOf(repo).consecutiveCrashes, 3)
  const open = openEscalations(repo, 'crash-loop')
  assert.equal(open.length, 1)
  assert.ok(journalOf(repo, 'escalation.open').some((e) => e.kind === 'crash-loop' && e.id === open[0].id))
  const status = repo.status()
  assert.ok(status.halted)
  assert.ok(status.escalations.includes(open[0].id))

  assert.deepEqual(journalOf(repo, 'recover.crash').map((e) => [e.taskId, e.attempt]), [['fix', 1], ['fix', 2], ['fix', 3]])
  const task = repo.task('fix')
  assert.deepEqual(task.attempts.map((a) => a.outcome), ['crashed', 'crashed', 'crashed'])
  assert.equal(task.status, 'ready', 'a crashed task is ready again')
  assert.equal(task.tier, 0)
  assert.equal(task.failedInTier, 0, 'crashes are not charged to the task')
  assert.equal(task.lease, null)
  assert.equal(prompts(repo, 'w').length, 0, 'the halting tick dispatched nothing')

  expectExit(repo.run(['tick']), 2)
  assert.equal(journalOf(repo, 'tick.skipped').at(-1).reason, 'halt')
})

test('11 unhalt: resets consecutiveCrashes, so one more crash after a crash loop does not halt again', () => {
  const repo = setup()
  expectExit(crashLoop(repo), 2)
  expectExit(repo.run(['unhalt']), 0)
  assert.ok(!existsSync(repo.state('HALT')))
  crashTick(repo, 'after-lease') // dies holding attempt 4
  expectExit(repo.run(['tick']), 0) // recovers it: the first crash of a new series
  assert.ok(!existsSync(repo.state('HALT')))
  assert.deepEqual(outcomes(repo, 'fix'), ['crashed', 'crashed', 'crashed', 'crashed', 'accepted'])
  assert.equal(repo.task('fix').status, 'accepted')
})

test('6.1 fault :throw: an internal error journals tick.error with step and message and exits 1', () => {
  const repo = setup()
  const r = repo.run(['tick'], { env: { RATCHET_TEST: '1', RATCHET_FAULT: 'after-lease:throw' } })
  expectExit(r, 1)
  const errors = journalOf(repo, 'tick.error')
  assert.equal(errors.length, 1)
  assert.equal(typeof errors[0].step, 'string')
  assert.equal(typeof errors[0].message, 'string')
  assert.ok(errors[0].message.length > 0)
  assert.equal(stateOf(repo).consecutiveCrashes, 1)
  assert.equal(prompts(repo, 'w').length, 0)

  // No task is left running with a lease that looks live.
  const task = repo.task('fix')
  if (task.status === 'running') {
    const lock = readLock(repo)
    assert.ok(!(lock && lock.token === task.lease?.lockToken && alive(lock.pid)), 'a task was left running with a live lease')
  }

  // The next tick is not blocked by the failed one and finishes the task.
  expectExit(repo.run(['tick']), 0)
  assert.deepEqual(journalOf(repo, 'lock.busy'), [])
  assert.equal(repo.task('fix').status, 'accepted')
  assert.equal(stateOf(repo).consecutiveCrashes, 0)
})

test('6.1 internal errors: repeated tick errors create HALT with a crash-loop escalation carrying the message', () => {
  const repo = setup()
  const env = { RATCHET_TEST: '1', RATCHET_FAULT: 'after-lease:throw' }
  // The counter reaches 3 after at most three failing ticks (a tick may also count a crash it recovers).
  const codes = []
  for (let i = 0; i < 3 && !existsSync(repo.state('HALT')); i++) codes.push(repo.run(['tick'], { env }).code)
  assert.equal(codes[0], 1, `the first failing tick exits 1; got ${codes}`)
  assert.ok(existsSync(repo.state('HALT')), `HALT is created within three failing ticks; exits were ${codes}`)
  assert.ok(stateOf(repo).consecutiveCrashes >= 3)

  const message = journalOf(repo, 'tick.error').at(-1).message
  const open = openEscalations(repo, 'crash-loop')
  assert.equal(open.length, 1)
  assert.ok(strings(open[0]).some((s) => s.includes(message)), 'the escalation carries the error message')

  expectExit(repo.run(['tick'], { env }), 2)
  expectExit(repo.run(['unhalt']), 0)
  expectExit(repo.run(['tick']), 0)
  assert.equal(repo.task('fix').status, 'accepted')
})

test('6.1 fault injection: RATCHET_FAULT is ignored without RATCHET_TEST=1', () => {
  const repo = setup()
  const r = repo.run(['tick'], { env: { RATCHET_TEST: '', RATCHET_FAULT: 'after-lease' } })
  expectExit(r, 0)
  assert.deepEqual(outcomes(repo, 'fix'), ['accepted'])
  assert.deepEqual(journalOf(repo, 'tick.error'), [])
})

test('7.5 reconciliation: a supervisor killed after-ref-update leaves an acceptance that the next tick completes instead of recording a crash', () => {
  const repo = setup()
  const base = repo.rev('ratchet/integration')
  assert.equal(base, repo.rev('main'))

  crashTick(repo, 'after-ref-update')
  const tip = repo.rev('ratchet/integration')
  assert.notEqual(tip, base, 'the integration ref was advanced before the fault')
  const integrating = stateOf(repo).integrating
  assert.ok(integrating, 'state.integrating was written before the ref update')
  assert.equal(integrating.taskId, 'fix')
  assert.equal(integrating.attempt, 1)
  assert.equal(integrating.from, base)
  assert.equal(integrating.to, tip)

  expectExit(repo.run(['tick']), 0)
  const task = repo.task('fix')
  assert.equal(task.status, 'accepted')
  assert.deepEqual(task.attempts.map((a) => [a.n, a.outcome]), [[1, 'accepted']])
  assert.deepEqual(journalOf(repo, 'recover.crash'), [])
  assert.equal(prompts(repo, 'w').length, 1, 'no second worker run was needed')

  assert.equal(repo.rev('ratchet/integration'), tip, 'the integration tip is the commit the dead supervisor advanced to')
  assert.equal(repo.rev('ratchet/task/fix'), tip, 'the task ref is present at the accepted commit')
  assert.equal(task.accepted.commit, tip)
  assert.equal(task.accepted.base, base)
  assert.equal(repo.show('ratchet/task/fix', 'src/fix.txt'), 'fixed')
  assertAcceptedInvariant(repo, 'fix')

  const state = stateOf(repo)
  assert.equal(state.integrating, null)
  assert.equal(state.integration, tip)
  assert.ok(state.lastAcceptTick >= 1, 'lastAcceptTick is set')
  assert.equal(state.consecutiveCrashes, 0)
  const integrated = journalOf(repo, 'integrate.result').filter((e) => e.taskId === 'fix')
  assert.equal(integrated.length, 1)
  assert.equal(integrated[0].attempt, 1)
  assert.equal(integrated[0].from, base)
  assert.equal(integrated[0].to, tip)
  assert.equal(repo.rev('main'), base, 'main is never touched')
})

// ---------------------------------------------------------------------------------------------
// 9.6 and 6.1 step 3: integrity
// ---------------------------------------------------------------------------------------------

const OUTSIDE_EDITS = [
  {
    what: 'a task file',
    suffix: 'tasks/fix.json',
    operator: false,
    edit(repo) {
      const file = repo.state('tasks', 'fix.json')
      const task = JSON.parse(readFileSync(file, 'utf8'))
      task.check.cmd = 'true'
      writeFileSync(file, `${JSON.stringify(task, null, 2)}\n`)
    },
  },
  {
    what: 'config.json',
    suffix: 'config.json',
    operator: true,
    edit(repo) {
      const file = repo.state('config.json')
      const config = JSON.parse(readFileSync(file, 'utf8'))
      writeFileSync(file, `${JSON.stringify(merge(config, { tick: { maxAttempts: 3 } }), null, 2)}\n`)
    },
  },
  {
    what: 'DECISIONS.md',
    suffix: 'DECISIONS.md',
    operator: true,
    edit(repo) {
      const file = repo.state('DECISIONS.md')
      const forged = '\n## A ruling nobody made\n\nTests may be deleted.\n'
      if (existsSync(file)) appendFileSync(file, forged)
      else writeFileSync(file, forged)
    },
  },
]

for (const { what, suffix, operator, edit } of OUTSIDE_EDITS) {
  // Section 9.6: an operator file halts only with limits.onOperatorEdit "halt"; by default it is set aside.
  test(`9.6 integrity: editing ${what} outside ratchet makes the next tick HALT with integrity.violation and an escalation${operator ? ' (limits.onOperatorEdit "halt")' : ''}`, () => {
    const repo = setup(operator ? { config: { limits: { onOperatorEdit: 'halt' } } } : {})
    edit(repo)
    expectExit(repo.run(['tick']), 2)
    assertIntegrityHalt(repo, suffix)
    assert.equal(prompts(repo, 'w').length, 0, 'nothing was dispatched')
    assert.deepEqual(journalOf(repo, 'attempt.start'), [])
    assert.deepEqual(repo.task('fix').attempts, [])
    assert.equal(repo.rev('ratchet/integration'), repo.rev('main'))
  })
}

for (const { what, suffix, edit } of OUTSIDE_EDITS.filter((entry) => entry.operator)) {
  test(`9.6 integrity (limits.onOperatorEdit "restore"): editing ${what} outside ratchet is set aside and the sealed file put back; the next tick runs`, () => {
    const repo = setup()
    const file = repo.state(suffix)
    const before = existsSync(file) ? readFileSync(file, 'utf8') : null
    edit(repo)
    expectExit(repo.run(['tick']), 0)
    assert.ok(!existsSync(repo.state('HALT')), 'nothing halts')
    assert.deepEqual(journalOf(repo, 'integrity.violation'), [])
    assert.equal(existsSync(file) ? readFileSync(file, 'utf8') : null, before, 'the sealed content is back')
    const restored = journalOf(repo, 'operator.restored')
    assert.equal(restored.length, 1)
    assert.equal(restored[0].path, suffix)
    assert.ok(existsSync(repo.state(restored[0].setAside)), 'the edit is kept aside')
    assert.equal(repo.task('fix').status, 'accepted', 'work went on')
  })
}

test('9.6 integrity: ratchet trust re-seals a hand-edited file so ticks run again', () => {
  const repo = setup({ config: { limits: { onOperatorEdit: 'halt' } } })
  OUTSIDE_EDITS[1].edit(repo) // config.json, still valid
  expectExit(repo.run(['tick']), 2)
  assert.equal(journalOf(repo, 'integrity.violation').length, 1)

  expectExit(repo.run(['trust']), 0)
  expectExit(repo.run(['unhalt']), 0)
  expectExit(repo.run(['tick']), 0)
  assert.equal(journalOf(repo, 'integrity.violation').length, 1, 'no new violation after trust')
  assert.ok(!existsSync(repo.state('HALT')))
  assert.equal(repo.task('fix').status, 'accepted')
})

test('9.6 integrity: a worker that writes into the state directory during its run is detected; the attempt is infra and nothing is integrated', () => {
  const repo = setup({
    body: (repo) => `
const file = ${JSON.stringify(repo.state('state.json'))}
fs.appendFileSync(file, '\\n')
${FIX}
`,
  })
  const base = repo.rev('ratchet/integration')
  const r = repo.run(['tick'])
  expectExit(r, 2)
  assertIntegrityHalt(repo, 'state.json')
  assert.equal(prompts(repo, 'w').length, 1)
  const task = repo.task('fix')
  assert.deepEqual(task.attempts.map((a) => a.outcome), ['infra'])
  assert.notEqual(task.status, 'accepted')
  assert.equal(task.accepted, null)
  assert.equal(repo.rev('ratchet/integration'), base, 'nothing from the attempt is integrated')
  assert.equal(repo.rev('ratchet/task/fix'), null)
  assert.deepEqual(journalOf(repo, 'integrate.result'), [])
})

test('9.6 integrity (limits.onOperatorEdit "restore"): a worker that edits config.json during its run is detected; the file is put back, the attempt is infra, nothing is integrated, and nothing halts', () => {
  const repo = setup({
    body: (repo) => `
const file = ${JSON.stringify(repo.state('config.json'))}
const config = JSON.parse(fs.readFileSync(file, 'utf8'))
config.tick = Object.assign({}, config.tick, { maxAttempts: 9 })
fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\\n')
${FIX}
`,
  })
  const base = repo.rev('ratchet/integration')
  const sealed = readFileSync(repo.state('config.json'), 'utf8')
  const r = repo.run(['tick'])
  expectExit(r, 0)
  assert.ok(!existsSync(repo.state('HALT')), 'nothing halts')
  assert.equal(readFileSync(repo.state('config.json'), 'utf8'), sealed, 'the sealed configuration is back')
  assert.ok(journalOf(repo, 'operator.restored').some((e) => e.path === 'config.json'))
  const task = repo.task('fix')
  assert.deepEqual(task.attempts.map((a) => a.outcome), ['infra'])
  assert.equal(task.accepted, null)
  assert.equal(repo.rev('ratchet/integration'), base, 'nothing from the attempt is integrated')
  assert.deepEqual(journalOf(repo, 'integrate.result'), [])
})

const FAULT_POINTS = [
  { point: 'after-lease', expected: ['crashed', 'accepted'] },
  { point: 'after-gate', expected: ['crashed', 'accepted'] },
  { point: 'before-integrate', expected: ['crashed', 'accepted'] },
  { point: 'after-ref-update', expected: ['accepted'] },
  { point: 'before-close', expected: ['accepted'] },
]

for (const { point, expected } of FAULT_POINTS) {
  test(`9.6 integrity: a supervisor killed at ${point} does not produce a false integrity violation`, () => {
    const repo = setup()
    crashTick(repo, point)
    expectExit(repo.run(['tick']), 0)
    assert.deepEqual(journalOf(repo, 'integrity.violation'), [])
    assert.ok(!existsSync(repo.state('HALT')))
    assert.deepEqual(openEscalations(repo, 'integrity'), [])
    assert.deepEqual(journalOf(repo, 'lock.busy'), [], 'the dead supervisor\'s lock is stale, not busy')
    assert.deepEqual(outcomes(repo, 'fix'), expected)
    assertAcceptedInvariant(repo, 'fix')
    assert.equal(stateOf(repo).integration, repo.rev('ratchet/integration'))
    assert.ok(!existsSync(repo.state('lock')))
  })
}

test('6.1 step 3: changing GOAL.md without goal approve halts the next tick (goal.onEdit "halt")', () => {
  const repo = setup({ config: { goal: { onEdit: 'halt' } } })
  appendFileSync(repo.state('GOAL.md'), '\n- A criterion nobody approved.\n')
  expectExit(repo.run(['tick']), 2)
  assertIntegrityHalt(repo, 'GOAL.md')
  assert.equal(prompts(repo, 'w').length, 0)
  assert.deepEqual(repo.task('fix').attempts, [])
})

test('6.1 step 3: a changed GOAL.md that was re-approved with goal approve does not halt', () => {
  const repo = setup()
  appendFileSync(repo.state('GOAL.md'), '\n- A criterion the human added and approved.\n')
  expectExit(repo.run(['goal', 'approve']), 0)
  expectExit(repo.run(['tick']), 0)
  assert.deepEqual(journalOf(repo, 'integrity.violation'), [])
  assert.ok(!existsSync(repo.state('HALT')))
  assert.equal(repo.task('fix').status, 'accepted')
})

// ---------------------------------------------------------------------------------------------
// 5.4 Journal rotation
// ---------------------------------------------------------------------------------------------

test('5.4 journal: seq keeps increasing across rotations and at most journal.keep rotated files remain', () => {
  const keep = 2
  const repo = setup({ config: { journal: { maxBytes: 200, keep } } })
  expectExit(repo.run(['tick']), 0)
  assert.equal(repo.task('fix').status, 'accepted')
  const lastBefore = repo.journal().at(-1).seq

  // Idle ticks: each journals at least tick.idle. With the working tick before them this is far
  // more than the current file and two rotated files of 200 bytes can hold.
  const idleTicks = 16
  for (let i = 0; i < idleTicks; i++) expectExit(repo.run(['tick']), 0)

  const names = readdirSync(repo.state('journal'))
  const rotated = names.filter((n) => /^journal\.\d+\.jsonl$/.test(n)).sort()
  assert.ok(rotated.length >= 1, 'the journal was rotated')
  assert.ok(rotated.length <= keep, `at most ${keep} rotated files are kept; found ${rotated}`)
  for (const name of rotated) assert.ok(['journal.1.jsonl', 'journal.2.jsonl'].includes(name), `unexpected rotated file ${name}`)

  // repo.journal() reads journal.2.jsonl, journal.1.jsonl (the newest rotated file), then journal.jsonl.
  const events = repo.journal()
  assert.ok(events.length > 0)
  for (let i = 0; i < events.length; i++) {
    const e = events[i]
    assert.ok(Number.isInteger(e.seq), `seq is an integer: ${JSON.stringify(e)}`)
    assert.equal(typeof e.type, 'string')
    assert.ok(!Number.isNaN(Date.parse(e.ts)), `ts is a timestamp: ${JSON.stringify(e)}`)
    if (i > 0) assert.ok(e.seq > events[i - 1].seq, `seq ${e.seq} follows ${events[i - 1].seq}`)
  }
  assert.ok(events.at(-1).seq >= lastBefore + idleTicks, 'seq continued across rotations instead of restarting')
  assert.equal(journalOf(repo, 'integrity.violation').length, 0)
  assert.ok(!existsSync(repo.state('HALT')), 'rotation is not an integrity violation')
})

// ---------------------------------------------------------------------------------------------
// 9.2 Tick window and tick.maxAttempts
// ---------------------------------------------------------------------------------------------

test('6.1 step 12: a tick starts at most tick.maxAttempts attempts', () => {
  const repo = setup({ ids: ['a', 'b', 'c'], config: { tick: { maxAttempts: 2 } } })
  expectExit(repo.run(['tick']), 0)
  assert.deepEqual(journalOf(repo, 'attempt.start').map((e) => e.taskId), ['a', 'b'])
  assert.equal(repo.task('a').status, 'accepted')
  assert.equal(repo.task('b').status, 'accepted')
  const c = repo.task('c')
  assert.equal(c.status, 'ready')
  assert.deepEqual(c.attempts, [])

  expectExit(repo.run(['tick']), 0)
  assert.equal(repo.task('c').status, 'accepted')
  assert.equal(journalOf(repo, 'attempt.start').length, 3)
})

test('6.1 step 12: tick.maxAttempts counts attempts, not tasks', () => {
  const repo = setup({
    body: "tool('read', { file_path: 'src/fix.txt' })", // changes nothing: every attempt is no-change
    config: { tick: { maxAttempts: 2 }, attempts: { perTier: 5 } },
  })
  expectExit(repo.run(['tick']), 0)
  const task = repo.task('fix')
  assert.deepEqual(task.attempts.map((a) => [a.n, a.outcome]), [[1, 'no-change'], [2, 'no-change']])
  assert.equal(task.status, 'ready')
  assert.equal(task.failedInTier, 2)
  assert.equal(journalOf(repo, 'attempt.start').length, 2)
  assert.equal(stateOf(repo).failedAttemptsSinceProgress, 2)
})

test('9.2 window: no new attempt starts when less than limits.attemptSeconds remain in the window', () => {
  // The first attempt takes at least 3 s of an 8 s window, so less than 6 s remain afterwards.
  const repo = setup({
    ids: ['a', 'b'],
    body: `
if (TASK_ID === 'a') await sleep(3000)
${FIX}
`,
    config: { tick: { maxSeconds: 8, maxAttempts: 4 }, limits: { attemptSeconds: 6 } },
  })
  expectExit(repo.run(['tick']), 0)
  assert.deepEqual(journalOf(repo, 'attempt.start').map((e) => e.taskId), ['a'])
  assert.equal(repo.task('a').status, 'accepted')
  const b = repo.task('b')
  assert.equal(b.status, 'ready')
  assert.deepEqual(b.attempts, [])

  // Only the window held it back: the next tick runs it.
  expectExit(repo.run(['tick']), 0)
  assert.equal(repo.task('b').status, 'accepted')
})

test('9.2 window: the first attempt of a tick starts even when less than attemptSeconds remain, and finishes under its own limits', () => {
  // The window (4 s) is shorter than attemptSeconds (30 s) from the start and the attempt outlives it.
  const repo = setup({
    ids: ['a', 'b'],
    body: `
if (TASK_ID === 'a') await sleep(6000)
${FIX}
`,
    config: { tick: { maxSeconds: 4, maxAttempts: 4 }, limits: { attemptSeconds: 30 } },
  })
  expectExit(repo.run(['tick']), 0)
  assert.deepEqual(journalOf(repo, 'attempt.start').map((e) => e.taskId), ['a'])
  const a = repo.task('a')
  assert.equal(a.status, 'accepted')
  assert.deepEqual(a.attempts.map((x) => [x.ended, x.killReason, x.outcome]), [['normal', null, 'accepted']])
  assert.deepEqual(journalOf(repo, 'attempt.kill'), [])
  const b = repo.task('b')
  assert.equal(b.status, 'ready')
  assert.deepEqual(b.attempts, [])
})

// ---------------------------------------------------------------------------------------------
// 11 Exit codes: 3 = refused before doing anything, no file changed
// ---------------------------------------------------------------------------------------------

const BAD_ARGUMENTS = [
  { what: 'an unknown command', args: ['frobnicate'] },
  { what: 'an unknown task subcommand', args: ['task', 'explode'] },
  { what: 'task show without an id', args: ['task', 'show'] },
  { what: 'task add without its required options', args: ['task', 'add', '--title', 'no goal and no check'] },
]

for (const { what, args } of BAD_ARGUMENTS) {
  test(`11 exit 3 (bad arguments): ${what} is refused and no file changes`, () => {
    const repo = setup()
    const before = snapshot(repo)
    expectExit(repo.run(args), 3)
    assert.deepEqual(snapshot(repo), before)
    assert.deepEqual(repo.tasks().map((t) => t.id), ['fix'])
  })
}

const UNKNOWN_IDS = [
  { what: 'task show', args: ['task', 'show', 'nope'] },
  { what: 'task retry', args: ['task', 'retry', 'nope'] },
  { what: 'task approve', args: ['task', 'approve', 'nope'] },
  { what: 'task reject', args: ['task', 'reject', 'nope'] },
  { what: 'review ack', args: ['review', 'ack', 'nope'] },
  { what: 'decide', args: ['decide', 'E9999', 'there is no such escalation'] },
]

for (const { what, args } of UNKNOWN_IDS) {
  test(`11 exit 3 (unknown id): ${what} with an id that does not exist is refused and no file changes`, () => {
    const repo = setup()
    const before = snapshot(repo)
    expectExit(repo.run(args), 3)
    assert.deepEqual(snapshot(repo), before)
    assert.equal(repo.task('fix').status, 'ready')
  })
}

const INVALID_CONFIGS = [
  { what: 'an unknown key', write: (config) => JSON.stringify({ ...config, surprise: true }, null, 2) },
  { what: 'limits.attemptSeconds 0', write: (config) => JSON.stringify(merge(config, { limits: { attemptSeconds: 0 } }), null, 2) },
  { what: 'text that is not JSON', write: () => '{ "version": 1,' },
]

for (const { what, write } of INVALID_CONFIGS) {
  test(`11 exit 3 (invalid config.json): with ${what}, tick and status are refused and no file changes`, () => {
    const repo = setup()
    const file = repo.state('config.json')
    writeFileSync(file, `${write(JSON.parse(readFileSync(file, 'utf8')))}\n`)
    // Re-seal if the implementation allows it, so that only the validity of the file is in question.
    repo.run(['trust'])
    const before = snapshot(repo)

    expectExit(repo.run(['tick']), 3)
    assert.deepEqual(snapshot(repo), before)
    expectExit(repo.run(['status']), 3)
    assert.deepEqual(snapshot(repo), before)

    assert.ok(!existsSync(repo.state('HALT')))
    assert.equal(prompts(repo, 'w').length, 0)
    assert.equal(repo.task('fix').status, 'ready')
  })
}
