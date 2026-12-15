import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createClock, createManualClock } from '../../src/clock.mjs'
import { RatchetError, exitCodeFor } from '../../src/errors.mjs'
import { acquireLock, inspectLock, pidAlive, pidNamespace, processInfo, readLock, releaseLock, waitForLock, withFileMutex } from '../../src/lock.mjs'

const SRC = fileURLToPath(new URL('../../src/', import.meta.url))
const created = []
const groups = []
const handles = []
function tmp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet lock ')))
  created.push(dir)
  return dir
}
after(() => {
  for (const handle of handles) {
    try {
      handle.release()
    } catch {
      // the test already replaced or removed this lock
    }
  }
  for (const pgid of groups) {
    try {
      process.kill(-pgid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

/** A context-shaped object: exactly what the lock functions use. */
function makeCtx({ file, pollSeconds = 0.05, killGraceSeconds = 0.5, clock = createClock({}) } = {}) {
  const lockFile = file ?? join(tmp(), 'state dir', 'lock')
  const logged = []
  return { paths: { lock: () => lockFile }, config: { monitor: { pollSeconds, killGraceSeconds } }, clock, log: (level, message) => logged.push([level, message]), lock: null, logged }
}

async function acquire(ctx, options) {
  const result = await acquireLock(ctx, options)
  if (result.acquired) handles.push(result.lock)
  return result
}

const readFile = (ctx) => JSON.parse(readFileSync(ctx.paths.lock(), 'utf8'))

/** A long-running process in its own process group (so its pid is also its process-group id). */
function sleeper() {
  const child = spawn('sleep', ['600'], { detached: true, stdio: 'ignore' })
  child.unref()
  groups.push(child.pid)
  return child.pid
}

/** The pid of a process that has already exited. */
function deadPid() {
  const result = spawnSync(process.execPath, ['-e', ''])
  assert.equal(result.status, 0)
  assert.equal(processInfo(result.pid).alive, false)
  return result.pid
}

async function eventually(check, message, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs
  for (;;) {
    const value = check()
    if (value) return value
    if (Date.now() > end) assert.fail(message)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const gone = (pid, what) => eventually(() => !processInfo(pid).alive, `${what} (pid ${pid}) is still running`)
const isoAgo = (ms) => new Date(Date.now() - ms).toISOString()
const lost = (error) => error instanceof RatchetError && error.code === 'E_LOCK_LOST' && exitCodeFor(error) === 1

/** Write a lock file as some other supervisor would have left it. */
function plant(ctx, record) {
  const full = { pid: 1, pidStartedAt: null, pidNamespace: pidNamespace(), host: hostname(), token: 'planted-token', startedAt: isoAgo(60_000), heartbeatAt: isoAgo(0), children: [], ...record }
  mkdirSync(dirname(ctx.paths.lock()), { recursive: true })
  writeFileSync(ctx.paths.lock(), `${JSON.stringify(full, null, 2)}\n`)
  return full
}

// ---------------------------------------------------------------------------------------------
// The lock file
// ---------------------------------------------------------------------------------------------

test('the lock is created exclusively and holds pid, pidStartedAt, host, token, startedAt, heartbeatAt and children', async () => {
  const ctx = makeCtx({ pollSeconds: 30 })
  const before = Date.now()
  const got = await acquire(ctx, { mode: 'tick' })
  assert.equal(got.acquired, true)
  assert.equal(got.replaced, null)
  assert.equal(ctx.lock, got.lock, 'ctx.lock is the handle')

  const record = readFile(ctx)
  // 'mode' (tick or cli) lets a tick wait for a short CLI command instead of skipping (section 6.1 step 1).
  assert.deepEqual(Object.keys(record).sort(), ['childStarts', 'children', 'heartbeatAt', 'host', 'mode', 'pid', 'pidNamespace', 'pidStartedAt', 'startedAt', 'token'])
  assert.equal(record.pid, process.pid)
  assert.equal(record.pidStartedAt, processInfo(process.pid).startToken)
  assert.equal(typeof record.pidStartedAt, 'string')
  assert.equal(record.host, hostname())
  assert.match(record.token, /^[0-9a-f]{32}$/)
  assert.equal(record.token, got.lock.token)
  assert.ok(Date.parse(record.startedAt) >= before - 1000 && Date.parse(record.startedAt) <= Date.now() + 1000)
  assert.equal(record.heartbeatAt, record.startedAt)
  assert.deepEqual(record.children, [])
  assert.deepEqual(readLock(ctx), record)
  assert.equal(got.lock.confirm(), true)
  assert.equal(got.lock.isHeld(), true)

  // Exclusive: a second supervisor does not get it, in either mode, and the file is untouched.
  for (const mode of ['cli', 'tick']) {
    const other = makeCtx({ file: ctx.paths.lock(), pollSeconds: 30 })
    const refused = await acquireLock(other, { mode })
    assert.equal(refused.acquired, false)
    assert.equal(refused.holder.pid, process.pid)
    assert.equal(refused.holder.token, record.token)
    assert.equal(other.lock, null)
  }
  assert.deepEqual(readFile(ctx), record)
  await assert.rejects(acquireLock(ctx), /already holds the lock/)

  assert.equal(got.lock.release(), true)
  assert.ok(!existsSync(ctx.paths.lock()), 'release removes the lock file')
  assert.equal(ctx.lock, null)
  assert.equal(got.lock.release(), false, 'releasing twice is harmless')
  assert.deepEqual(readdirSync(dirname(ctx.paths.lock())), [], 'nothing else is left in the state directory')
  assert.equal(readLock(ctx), null)

  // A new acquisition gets a new random token.
  const again = await acquire(ctx)
  assert.notEqual(again.lock.token, record.token)
  assert.equal(releaseLock(ctx), true)
  assert.equal(releaseLock(ctx), false)
})

test('the holder refreshes heartbeatAt every poll interval', async () => {
  const clock = createManualClock({ now: '2026-01-01T00:00:00.000Z' })
  const ctx = makeCtx({ pollSeconds: 0.03, clock })
  const { lock } = await acquire(ctx, { mode: 'tick' })
  const first = readFile(ctx)
  assert.equal(first.heartbeatAt, '2026-01-01T00:00:00.000Z')
  clock.advance(7000)
  await eventually(() => readFile(ctx).heartbeatAt === '2026-01-01T00:00:07.000Z', 'the heartbeat timer did not refresh heartbeatAt')
  const second = readFile(ctx)
  assert.equal(second.token, first.token)
  assert.equal(second.startedAt, first.startedAt, 'startedAt does not move')
  clock.advance(1000)
  assert.equal(lock.heartbeat(), true, 'a heartbeat can also be requested')
  assert.equal(readFile(ctx).heartbeatAt, '2026-01-01T00:00:08.000Z')
  lock.release()
  clock.advance(5000)
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.ok(!existsSync(ctx.paths.lock()), 'no heartbeat after release')
  assert.equal(lock.heartbeat(), false)
})

test('children are recorded in the lock file immediately, with the start time of each group leader', async () => {
  const ctx = makeCtx({ pollSeconds: 30 })
  const { lock } = await acquire(ctx)
  const a = sleeper()
  const b = sleeper()
  lock.addChild(a)
  assert.deepEqual(readFile(ctx).children, [a], 'written by the time addChild returns')
  lock.addChild(b)
  assert.deepEqual(readFile(ctx).children, [a, b])
  assert.deepEqual(lock.children(), [a, b])
  assert.equal(readFile(ctx).childStarts[String(a)], processInfo(a).startToken)
  assert.equal(typeof readFile(ctx).childStarts[String(b)], 'string')
  lock.removeChild(a)
  assert.deepEqual(readFile(ctx).children, [b])
  assert.equal(readFile(ctx).childStarts[String(a)], undefined)
  lock.removeChild(a)
  lock.removeChild(987654321)
  assert.deepEqual(readFile(ctx).children, [b])
  for (const bad of [0, 1, -5, 1.5, '123', null]) assert.throws(() => lock.addChild(bad), TypeError)

  await lock.killChildren()
  await gone(b, 'a recorded child after killChildren')
  assert.equal(processInfo(a).alive, true, 'a child that was removed is not killed')
  lock.release()
})

test('confirm re-reads the lock and compares the token; a lost lock is never written to or removed', async () => {
  const ctx = makeCtx({ pollSeconds: 30 })
  const seen = []
  const { lock } = await acquire(ctx, { onLost: (error) => seen.push(error) })
  assert.equal(lock.confirm(), true)

  // Another supervisor replaced the lock.
  const theirs = plant(ctx, { pid: process.pid, pidStartedAt: processInfo(process.pid).startToken, token: 'someone-else' })
  assert.throws(() => lock.confirm(), lost)
  assert.equal(seen.length, 1, 'onLost is called once')
  assert.ok(lost(seen[0]))
  assert.match(seen[0].message, new RegExp(`pid ${process.pid}`))
  assert.equal(lock.isHeld(), false)
  assert.throws(() => lock.confirm(), lost)
  assert.equal(seen.length, 1)
  assert.throws(() => lock.addChild(sleeper()), lost, 'recording a child fails, so the caller kills what it just started')
  assert.doesNotThrow(() => lock.removeChild(12345))
  assert.equal(lock.heartbeat(), false)
  assert.throws(() => lock.release(), lost, 'release confirms the token first')
  assert.deepEqual(readFile(ctx), theirs, 'the other supervisor\'s lock is untouched')
  assert.equal(ctx.lock, null)

  // The lock file vanished.
  const ctx2 = makeCtx({ pollSeconds: 30 })
  const second = (await acquire(ctx2)).lock
  rmSync(ctx2.paths.lock())
  assert.throws(() => second.confirm(), lost)
  assert.throws(() => second.release(), lost)
  assert.ok(!existsSync(ctx2.paths.lock()), 'nothing is recreated')
})

test('the heartbeat notices a lost lock, reports it once and stops', async () => {
  const ctx = makeCtx({ pollSeconds: 0.03 })
  const seen = []
  const { lock } = await acquire(ctx, { mode: 'tick', onLost: (error) => seen.push(error) })
  const theirs = plant(ctx, { pid: process.pid, pidStartedAt: processInfo(process.pid).startToken, token: 'replacement' })
  await eventually(() => seen.length > 0, 'onLost was not called by the heartbeat')
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(seen.length, 1)
  assert.ok(lost(seen[0]))
  assert.deepEqual(readFile(ctx), theirs, 'the heartbeat did not overwrite the replacement')
  assert.equal(lock.isHeld(), false)
})

// ---------------------------------------------------------------------------------------------
// Waiting for the lock
// ---------------------------------------------------------------------------------------------

test('waitForLock gives up after the wait with E_LOCK_BUSY naming the holder', async () => {
  const holder = makeCtx({ pollSeconds: 30 })
  const held = (await acquire(holder, { mode: 'tick' })).lock
  const ctx = makeCtx({ file: holder.paths.lock(), pollSeconds: 30 })
  const started = Date.now()
  await assert.rejects(waitForLock(ctx, { waitSeconds: 0.4 }), (error) => {
    assert.ok(error instanceof RatchetError)
    assert.equal(error.code, 'E_LOCK_BUSY')
    assert.equal(exitCodeFor(error), 3)
    assert.ok(error.message.includes(`pid ${process.pid}`), error.message)
    assert.ok(error.message.includes(hostname()))
    assert.equal(error.details.holderPid, process.pid)
    assert.equal(error.details.holder.token, held.token)
    return true
  })
  const waited = Date.now() - started
  assert.ok(waited >= 380 && waited < 5000, `waited ${waited} ms`)
  assert.equal(ctx.lock, null)
  assert.equal(held.confirm(), true, 'the holder is undisturbed')

  const once = Date.now()
  await assert.rejects(waitForLock(ctx, { waitSeconds: 0 }), (error) => error.code === 'E_LOCK_BUSY')
  assert.ok(Date.now() - once < 1000, 'a wait of 0 tries once')
  for (const bad of [-1, Number.NaN, '30', Infinity]) {
    await assert.rejects(waitForLock(ctx, { waitSeconds: bad }), (error) => error.code === 'E_USAGE_WAIT' && exitCodeFor(error) === 3)
  }
  held.release()
})

test('waitForLock takes the lock as soon as the holder releases it', async () => {
  const holder = makeCtx({ pollSeconds: 30 })
  const held = (await acquire(holder)).lock
  const ctx = makeCtx({ file: holder.paths.lock(), pollSeconds: 30 })
  setTimeout(() => held.release(), 250)
  const started = Date.now()
  const lock = await waitForLock(ctx, { waitSeconds: 20 })
  handles.push(lock)
  assert.ok(Date.now() - started < 5000)
  assert.equal(ctx.lock, lock)
  assert.equal(readFile(ctx).token, lock.token)
  assert.notEqual(lock.token, held.token)
  lock.release()
})

// ---------------------------------------------------------------------------------------------
// Staleness (section 9.1)
// ---------------------------------------------------------------------------------------------

test('a lock whose pid is not alive is stale at once: any command replaces it and kills the recorded children', async () => {
  for (const mode of ['cli', 'tick']) {
    const ctx = makeCtx({ pollSeconds: 30, killGraceSeconds: 0.5 })
    const child = sleeper()
    const other = sleeper()
    const stale = plant(ctx, { pid: deadPid(), pidStartedAt: 'ticks:1', heartbeatAt: isoAgo(0), children: [child], childStarts: { [child]: processInfo(child).startToken } })
    const started = Date.now()
    const got = await acquire(ctx, { mode })
    assert.equal(got.acquired, true, `mode ${mode}`)
    assert.ok(Date.now() - started < 10_000, 'a dead holder is not waited for')
    assert.equal(got.replaced.pid, stale.pid)
    assert.equal(got.replaced.token, 'planted-token')
    assert.deepEqual(got.replaced.children, [child])
    assert.equal(got.lock.replaced, got.replaced)
    assert.notEqual(readFile(ctx).token, 'planted-token')
    assert.equal(readFile(ctx).pid, process.pid)
    await gone(child, 'the child group recorded in the stale lock')
    assert.equal(processInfo(other).alive, true, 'a process that was not recorded is left alone')
    got.lock.release()
  }
})

test('a lock whose pid is alive but started at another time belongs to nobody: it is replaced and that process is not touched', async () => {
  const ctx = makeCtx({ pollSeconds: 30 })
  const unrelated = sleeper()
  plant(ctx, { pid: unrelated, pidStartedAt: 'lstart:Thu Jan  1 00:00:00 1970', heartbeatAt: isoAgo(0) })
  const got = await acquire(ctx, { mode: 'cli' })
  assert.equal(got.acquired, true)
  assert.equal(got.replaced.pid, unrelated)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(processInfo(unrelated).alive, true, 'the process that merely reuses the pid is not killed')
  got.lock.release()
})

test('a live holder with a fresh heartbeat is never replaced, and judging it does not wait', async () => {
  const ctx = makeCtx({ pollSeconds: 2, killGraceSeconds: 1 })
  const holder = sleeper()
  // 5 poll intervals plus the kill grace is 11 s; this heartbeat is 9 s old.
  const planted = plant(ctx, { pid: holder, pidStartedAt: processInfo(holder).startToken, heartbeatAt: isoAgo(9000) })
  const started = Date.now()
  const got = await acquireLock(ctx, { mode: 'tick' })
  assert.equal(got.acquired, false)
  assert.equal(got.reason, 'held')
  assert.equal(got.holder.pid, holder)
  assert.ok(Date.now() - started < 2000, 'no two-poll wait for a heartbeat that is not old')
  assert.equal(processInfo(holder).alive, true)
  assert.deepEqual(readFile(ctx), planted)
  assert.deepEqual(await inspectLock(ctx), { state: 'live', holder: readLock(ctx), reason: 'held' })
})

test('an old heartbeat is given two further poll intervals; if it has not advanced, a tick kills the holder and its children and replaces the lock', async () => {
  const poll = 0.4
  const ctx = makeCtx({ pollSeconds: poll, killGraceSeconds: 0.5 })
  const holder = sleeper()
  const child = sleeper()
  // Older than 5 poll intervals plus the kill grace (2.5 s).
  const planted = plant(ctx, {
    pid: holder,
    pidStartedAt: processInfo(holder).startToken,
    heartbeatAt: isoAgo(6000),
    children: [child],
    childStarts: { [child]: processInfo(child).startToken },
  })

  // A CLI command never replaces a lock whose pid is alive, and does not wait around either.
  const cliStarted = Date.now()
  const cli = await acquireLock(ctx, { mode: 'cli' })
  assert.equal(cli.acquired, false)
  assert.equal(cli.holder.pid, holder)
  assert.ok(Date.now() - cliStarted < 2 * poll * 1000 - 100, 'a CLI command does not sit out the two poll intervals')
  assert.equal(processInfo(holder).alive, true)
  assert.deepEqual(readFile(ctx), planted)
  assert.equal((await inspectLock(ctx)).state, 'live', 'without patience an old heartbeat is not yet stale')
  assert.equal((await inspectLock(ctx, { patient: true })).state, 'stale')
  assert.equal(processInfo(holder).alive, true, 'inspecting never kills')

  const started = Date.now()
  const got = await acquire(ctx, { mode: 'tick' })
  const elapsed = Date.now() - started
  assert.equal(got.acquired, true)
  assert.ok(elapsed >= 2 * poll * 1000 - 20, `the tick waited two further poll intervals (${elapsed} ms)`)
  assert.equal(got.replaced.pid, holder)
  await gone(holder, 'the hung holder')
  await gone(child, 'the hung holder\'s recorded child')
  assert.equal(readFile(ctx).pid, process.pid)
  got.lock.release()
})

test('an old heartbeat that advances during the two poll intervals is a live lock', async () => {
  // The holder heartbeats normally; the judge's wall clock is an hour ahead, so the heartbeat looks old.
  const holderCtx = makeCtx({ pollSeconds: 0.05 })
  const held = (await acquire(holderCtx, { mode: 'tick' })).lock
  const ahead = { now: () => new Date(Date.now() + 3_600_000), iso: () => new Date(Date.now() + 3_600_000).toISOString(), mono: () => performance.now() }
  const ctx = makeCtx({ file: holderCtx.paths.lock(), pollSeconds: 0.2, clock: ahead })
  const started = Date.now()
  const got = await acquireLock(ctx, { mode: 'tick' })
  assert.equal(got.acquired, false)
  assert.equal(got.reason, 'held')
  assert.ok(Date.now() - started >= 380, 'it waited the two poll intervals before deciding')
  assert.equal(held.confirm(), true, 'the live holder keeps its lock')
  assert.equal(readFile(ctx).token, held.token)
  held.release()
})

test('a child id that now belongs to another process is not killed; one with no recorded start time is', async () => {
  const ctx = makeCtx({ pollSeconds: 30 })
  const reused = sleeper()
  const unknown = sleeper()
  plant(ctx, { pid: deadPid(), children: [reused, unknown, process.pid], childStarts: { [reused]: 'lstart:Thu Jan  1 00:00:00 1970' } })
  const got = await acquire(ctx, { mode: 'tick' })
  assert.equal(got.acquired, true)
  await gone(unknown, 'the recorded child without a start time')
  assert.equal(processInfo(reused).alive, true, 'a process group whose leader started at another time is somebody else\'s')
  assert.ok(ctx.logged.some(([level, message]) => level === 'warn' && message.includes(String(reused))), JSON.stringify(ctx.logged))
  got.lock.release()
})

test('a lock from another host is judged by its heartbeat only, and nothing local is killed for it', async () => {
  const poll = 0.2
  const ctx = makeCtx({ pollSeconds: poll, killGraceSeconds: 0.2 })
  const local = sleeper()
  const localChild = sleeper()
  plant(ctx, { host: 'some-other-machine.invalid', pid: local, heartbeatAt: isoAgo(0), children: [localChild] })
  assert.equal((await acquireLock(ctx, { mode: 'tick' })).acquired, false, 'fresh heartbeat: live')
  assert.equal((await acquireLock(ctx, { mode: 'cli' })).acquired, false)

  plant(ctx, { host: 'some-other-machine.invalid', pid: deadPid(), heartbeatAt: isoAgo(0) })
  assert.equal((await acquireLock(ctx, { mode: 'cli' })).acquired, false, 'a pid on another host cannot be checked here')

  plant(ctx, { host: 'some-other-machine.invalid', pid: local, heartbeatAt: isoAgo(60_000), children: [localChild] })
  assert.equal((await acquireLock(ctx, { mode: 'cli' })).acquired, false, 'a CLI command does not replace it')
  const got = await acquire(ctx, { mode: 'tick' })
  assert.equal(got.acquired, true, 'a tick replaces it once the heartbeat stayed old')
  assert.equal(got.replaced.host, 'some-other-machine.invalid')
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(processInfo(local).alive, true, 'the same pid on this host is another process')
  assert.equal(processInfo(localChild).alive, true)
  got.lock.release()
})

test('an unreadable lock file is busy for a CLI command and replaced by a tick after two poll intervals', async () => {
  const ctx = makeCtx({ pollSeconds: 0.1 })
  mkdirSync(dirname(ctx.paths.lock()), { recursive: true })
  writeFileSync(ctx.paths.lock(), '{ "pid": 12, "tok')
  const cli = await acquireLock(ctx, { mode: 'cli' })
  assert.equal(cli.acquired, false)
  assert.equal(cli.holder, null)
  await assert.rejects(waitForLock(ctx, { waitSeconds: 0 }), (error) => error.code === 'E_LOCK_BUSY' && /unreadable/.test(error.message))
  assert.equal(readLock(ctx), null)
  const started = Date.now()
  const got = await acquire(ctx, { mode: 'tick' })
  assert.equal(got.acquired, true)
  assert.ok(Date.now() - started >= 180)
  assert.equal(readFile(ctx).pid, process.pid)
  got.lock.release()
})

test('inspectLock and processInfo', async () => {
  const ctx = makeCtx({ pollSeconds: 30 })
  assert.deepEqual(await inspectLock(ctx), { state: 'free', holder: null, reason: 'no-lock' })
  plant(ctx, { pid: deadPid() })
  const stale = await inspectLock(ctx)
  assert.equal(stale.state, 'stale')
  assert.equal(stale.reason, 'pid-dead')
  assert.ok(existsSync(ctx.paths.lock()), 'inspecting does not remove a stale lock')

  const own = processInfo(process.pid)
  assert.equal(own.alive, true)
  assert.equal(typeof own.startToken, 'string')
  assert.deepEqual(processInfo(process.pid), own, 'the start token of a process is stable')
  const pid = sleeper()
  assert.notEqual(processInfo(pid).startToken, null)
  assert.equal(pidAlive(pid), true)
  for (const bad of [0, -1, 1.5, '12', null]) {
    assert.deepEqual(processInfo(bad), { alive: false, startToken: null })
    assert.equal(pidAlive(bad), false)
  }
  assert.deepEqual(processInfo(deadPid()), { alive: false, startToken: null })
})

test('processInfo reads state and start time from a proc filesystem where there is one (Linux)', () => {
  const proc = tmp()
  const stat = (pid, comm, state, start) => {
    mkdirSync(join(proc, String(pid)))
    writeFileSync(join(proc, String(pid), 'stat'), `${pid} (${comm}) ${state} 1 ${pid} ${pid} 0 -1 4194560 100 0 0 0 5 3 0 0 20 0 1 0 ${start} 1000000 200 18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 0 17 3 0 0 0 0 0\n`)
  }
  stat(4242, 'node', 'S', 987654)
  stat(4243, 'odd ) (name 9', 'R', 111)
  stat(4244, 'defunct', 'Z', 222)
  stat(4245, 'dead', 'X', 333)
  assert.deepEqual(processInfo(4242, { procRoot: proc }), { alive: true, startToken: 'ticks:987654' })
  assert.deepEqual(processInfo(4243, { procRoot: proc }), { alive: true, startToken: 'ticks:111' }, 'a command name with spaces and parentheses')
  assert.deepEqual(processInfo(4244, { procRoot: proc }), { alive: false, startToken: null }, 'a zombie is not alive')
  assert.deepEqual(processInfo(4245, { procRoot: proc }), { alive: false, startToken: null })
  assert.deepEqual(processInfo(4246, { procRoot: proc }), { alive: false, startToken: null }, 'no such process')
  // The same pid started at another time has another token: that is how a reused pid is told apart.
  rmSync(join(proc, '4242'), { recursive: true })
  stat(4242, 'node', 'S', 987999)
  assert.equal(processInfo(4242, { procRoot: proc }).startToken, 'ticks:987999')
  // Without a proc filesystem, `ps` answers.
  assert.equal(processInfo(process.pid, { procRoot: null }).alive, true)
  assert.match(processInfo(process.pid, { procRoot: null }).startToken, /^lstart:\w{3} \w{3} +\d+ \d\d:\d\d:\d\d \d{4}$/)
  assert.deepEqual(processInfo(deadPid(), { procRoot: null }), { alive: false, startToken: null })
})

// ---------------------------------------------------------------------------------------------
// The file mutex
// ---------------------------------------------------------------------------------------------

test('withFileMutex runs the function, returns its result and always removes the mutex file', () => {
  const file = join(tmp(), 'dir', 'thing.mutex')
  assert.equal(withFileMutex(file, () => {
    assert.ok(existsSync(file), 'the mutex file exists while held')
    assert.equal(Number(readFileSync(file, 'utf8').split(' ')[0]), process.pid)
    return 42
  }), 42)
  assert.ok(!existsSync(file))
  assert.throws(() => withFileMutex(file, () => {
    throw new Error('inside')
  }), /inside/)
  assert.ok(!existsSync(file), 'released when the function throws')
  assert.throws(() => withFileMutex(file, () => withFileMutex(file, () => 1)), /already held by this process/)
  assert.ok(!existsSync(file))
  assert.throws(() => withFileMutex(file, async () => 1), /must be synchronous/)
  assert.ok(!existsSync(file))
  assert.deepEqual(readdirSync(dirname(file)), [], 'no temporary file is left behind')
})

test('withFileMutex takes over a mutex whose holder died, and waits for one whose holder is alive', () => {
  const file = join(tmp(), 'thing.mutex')
  writeFileSync(file, `${deadPid()} deadbeefdeadbeef ${hostname()} ${pidNamespace() ?? '-'}\n`)
  const started = Date.now()
  assert.equal(withFileMutex(file, () => 'got it'), 'got it')
  assert.ok(Date.now() - started < 2000, 'a dead holder is not waited for')

  const live = sleeper()
  writeFileSync(file, `${live} 0123456789abcdef ${hostname()} ${pidNamespace() ?? '-'}\n`)
  const waitStart = Date.now()
  assert.throws(() => withFileMutex(file, () => 1, { waitMs: 200 }), (error) => {
    assert.ok(error instanceof RatchetError)
    assert.equal(error.code, 'E_MUTEX_BUSY')
    assert.equal(error.details.holderPid, live)
    return true
  })
  assert.ok(Date.now() - waitStart >= 190)
  assert.ok(existsSync(file), 'a live holder\'s mutex is left in place')
  // A holder that is alive but has not moved for the stale period is taken over.
  assert.equal(withFileMutex(file, () => 'taken over', { waitMs: 5000, staleMs: 150 }), 'taken over')
  assert.ok(!existsSync(file))
  // A mutex from another host can only be judged by time.
  writeFileSync(file, `${deadPid()} 0123456789abcdef another-host.invalid\n`)
  assert.throws(() => withFileMutex(file, () => 1, { waitMs: 100 }), (error) => error.code === 'E_MUTEX_BUSY')
  assert.equal(withFileMutex(file, () => 'ok', { waitMs: 5000, staleMs: 100 }), 'ok')
})

test('withFileMutex gives mutual exclusion between processes', async () => {
  const dir = tmp()
  const mutex = join(dir, 'counter.mutex')
  const counter = join(dir, 'counter')
  const script = join(dir, 'bump.mjs')
  writeFileSync(counter, '0')
  writeFileSync(script, `
import { readFileSync, writeFileSync } from 'node:fs'
import { withFileMutex } from ${JSON.stringify(join(SRC, 'lock.mjs'))}
const [mutex, counter, rounds] = process.argv.slice(2)
for (let i = 0; i < Number(rounds); i++) {
  withFileMutex(mutex, () => {
    const n = Number(readFileSync(counter, 'utf8'))
    writeFileSync(counter, String(n + 1))
  })
}
`)
  const rounds = 150
  const workers = 4
  const exits = await Promise.all(Array.from({ length: workers }, () => new Promise((resolve) => {
    const child = spawn(process.execPath, [script, mutex, counter, String(rounds)], { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (code) => resolve({ code, stderr }))
  })))
  for (const exit of exits) assert.equal(exit.code, 0, exit.stderr)
  assert.equal(Number(readFileSync(counter, 'utf8')), workers * rounds, 'no increment was lost')
  assert.deepEqual(readdirSync(dir).sort(), ['bump.mjs', 'counter'])
})
