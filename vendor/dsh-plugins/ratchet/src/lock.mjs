/**
 * The supervisor lock of DESIGN.md section 9.1, and the short file mutex the state directory's writers
 * share.
 *
 * `.ratchet/lock` holds `{ pid, pidStartedAt, pidNamespace, host, token, startedAt, heartbeatAt, children }` and is
 * created exclusively. The holder refreshes `heartbeatAt` on a timer and records the process-group id of
 * every runner and command it starts. A lock is stale when its process is gone (or the pid now belongs
 * to another process), or when its heartbeat is old and stays unchanged for two more poll intervals.
 * Whoever replaces a stale lock first kills what the dead holder left running.
 *
 * `children` is the list of process-group ids, as the design specifies. Beside it the lock carries
 * `childStarts`, the start time of each group leader as it was when the group was recorded, so that a
 * stale lock found after a reboot or a pid wrap-around never gets an unrelated process group killed.
 *
 * Time: heartbeat age is a wall-clock comparison (`ctx.clock.now()`); the heartbeat cadence, the wait of
 * two poll intervals and every timeout use real elapsed time.
 */
import { isObject } from './records.mjs'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, linkSync, openSync, closeSync, readFileSync, readdirSync, readlinkSync, renameSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { hostname } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { monoNow, sleep } from './clock.mjs'
import { RatchetError, isRatchetError } from './errors.mjs'
import { killGroup } from './exec.mjs'
import { createExclusive, ensureDir, jsonText, readTextIfExists, removeFile, writeAtomic } from './fsx.mjs'

/** Errors from link(2) that mean "this filesystem has no hard links". */
const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK', 'EACCES'])
/** How long a mutex whose holder is alive may be observed unchanged before it is taken over. */
const MUTEX_STALE_MS = 120_000
/** How long to wait for a mutex before giving up. */
const MUTEX_WAIT_MS = 150_000
/** How long to wait for a process to disappear after SIGKILL. */
const REAP_MS = 3000
/** How often a command waiting for the lock looks again. */
const WAIT_POLL_MS = 100
/** How many times one acquisition re-examines a lock that keeps changing under it. */
const ACQUIRE_ROUNDS = 8

const heldMutexes = new Set()
const napCell = new Int32Array(new SharedArrayBuffer(4))
/** The proc filesystem, where there is one (Linux). */
const PROC_ROOT = existsSync('/proc/self/stat') ? '/proc' : null
/** PID values are meaningful only inside the namespace which recorded them. */
export function pidNamespace() {
  if (PROC_ROOT === null) return null
  try { return readlinkSync(`${PROC_ROOT}/self/ns/pid`) } catch { return null }
}

function samePidSpace(record) {
  if (record.host !== hostname()) return false
  const current = pidNamespace()
  // Non-proc platforms have no Linux PID namespace. Legacy Linux records are
  // deliberately heartbeat-only: a missing namespace does not prove PID identity.
  return PROC_ROOT === null ? record.pidNamespace === null : current !== null && record.pidNamespace === current
}

let ownStartToken
let ownGroup

/**
 * Block this thread for a few milliseconds.
 * @param {number} ms
 * @returns {void}
 */
function nap(ms) {
  Atomics.wait(napCell, 0, 0, Math.max(1, ms))
}

/**
 * Whether a process id names an existing process (a zombie counts; see `processInfo` for a check that
 * does not count zombies).
 * @param {number} pid
 * @returns {boolean}
 */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

/**
 * The fields of `<procRoot>/<pid>/stat` after the command name: state, ppid, pgrp, ..., starttime at
 * index 19. The command name may itself contain spaces and parentheses, so the fields are counted from
 * the last closing parenthesis.
 * @param {string} procRoot the proc filesystem
 * @param {number | 'self'} pid
 * @returns {string[] | null | undefined} `null` when there is no such process, `undefined` when unknown
 */
function procStat(procRoot, pid) {
  let stat
  try {
    stat = readFileSync(`${procRoot}/${pid}/stat`, 'latin1')
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ESRCH' ? null : undefined
  }
  return stat.slice(stat.lastIndexOf(')') + 2).trim().split(' ')
}

/**
 * Ask `ps` for columns of one process.
 * @param {number} pid
 * @param {string[]} columns `ps -o` keywords
 * @returns {string | null | undefined} the output line, `null` when there is no such process, `undefined`
 *   when `ps` could not be run
 */
function psColumns(pid, columns) {
  const result = spawnSync('ps', [...columns.flatMap((column) => ['-o', `${column}=`]), '-p', String(pid)], {
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: `${process.env.PATH ?? ''}:/usr/bin:/bin`, LC_ALL: 'C', TZ: 'UTC' },
  })
  if (result.error || result.status === null) return undefined
  const line = (result.stdout ?? '').trim()
  return result.status === 0 && line !== '' ? line : null
}

/**
 * Whether a process exists (zombies do not count) and an opaque token for its start time. The token of
 * one process never changes, and two processes that reuse a pid have different tokens, so comparing it
 * with a recorded token tells "the same process" from "the pid was reused".
 *
 * On Linux the token is the start time in clock ticks since boot, read from `/proc` (a wall-clock start
 * time would shift whenever the system clock is stepped); elsewhere it is what `ps -o lstart` prints in
 * UTC.
 *
 * @param {number} pid
 * @param {{ procRoot?: string | null }} [options] the proc filesystem to read (default `/proc` where it
 *   exists; null: use `ps`)
 * @returns {{ alive: boolean, startToken: string | null }} `startToken` is null when the process is gone
 *   or its start time cannot be read on this system
 */
export function processInfo(pid, { procRoot = PROC_ROOT } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return { alive: false, startToken: null }
  if (procRoot !== null) {
    const fields = procStat(procRoot, pid)
    if (fields === null) return { alive: false, startToken: null }
    if (fields !== undefined) {
      if (fields[0] === 'Z' || fields[0] === 'X') return { alive: false, startToken: null }
      return { alive: true, startToken: /^\d+$/.test(fields[19] ?? '') ? `ticks:${fields[19]}` : null }
    }
  }
  const line = psColumns(pid, ['stat', 'lstart'])
  if (line === null) return { alive: false, startToken: null }
  if (line === undefined) return { alive: pidAlive(pid), startToken: null }
  const gap = line.search(/\s/)
  const stat = gap === -1 ? line : line.slice(0, gap)
  if (stat.startsWith('Z')) return { alive: false, startToken: null }
  const started = gap === -1 ? '' : line.slice(gap).trim().replace(/\s+/g, ' ')
  return { alive: true, startToken: started === '' ? null : `lstart:${started}` }
}

/**
 * The process-group id of this process, or null when it cannot be determined.
 * @returns {number | null}
 */
function ownProcessGroup() {
  if (ownGroup !== undefined) return ownGroup
  let group = null
  const fields = PROC_ROOT === null ? undefined : procStat(PROC_ROOT, 'self')
  if (fields) group = Number(fields[2])
  else {
    const line = psColumns(process.pid, ['pgid'])
    if (typeof line === 'string') group = Number(line)
  }
  ownGroup = Number.isInteger(group) && group > 0 ? group : null
  return ownGroup
}

/**
 * @param {string} file the mutex file
 * @returns {{ raw: string, pid: number, token: string, host: string } | null} null when the file is gone
 */
function readMutex(file) {
  const raw = readTextIfExists(file)
  if (raw === null) return null
  const [pid, token = '', host = '', namespace = '-'] = raw.trim().split(' ')
  return { raw, pid: Number(pid), token, host, pidNamespace: namespace === '-' ? null : namespace }
}

/**
 * Remove a mutex file that was judged abandoned, but only if it is still the file that was judged.
 * @param {string} file
 * @param {string} raw the content that was judged
 * @returns {void}
 */
function breakMutex(file, raw) {
  const aside = `${file}.stale-${process.pid}-${randomBytes(4).toString('hex')}`
  try {
    renameSync(file, aside)
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  if (readTextIfExists(aside) !== raw) {
    // Someone else took the mutex in between and this is their file: put it back.
    try {
      linkSync(aside, file)
    } catch (error) {
      if (error.code !== 'EEXIST') {
        removeFile(aside)
        throw error
      }
    }
  }
  removeFile(aside)
}

/**
 * @param {string} file
 * @param {string} content
 * @returns {boolean} true when this call created the mutex file with `content`
 */
function createMutexFile(file, content) {
  const temp = `${file}.new-${process.pid}-${randomBytes(4).toString('hex')}`
  writeFileSync(temp, content)
  try {
    linkSync(temp, file)
    return true
  } catch (error) {
    if (error.code === 'EEXIST') return false
    if (!LINK_UNSUPPORTED.has(error.code)) throw error
  } finally {
    removeFile(temp)
  }
  let fd
  try {
    fd = openSync(file, 'wx')
  } catch (error) {
    if (error.code === 'EEXIST') return false
    throw error
  }
  try {
    writeSync(fd, content)
  } finally {
    closeSync(fd)
  }
  return true
}

/**
 * Run a synchronous function while holding a file mutex: mutual exclusion between processes for the few
 * milliseconds a read-modify-write of a shared file takes. The supervisor, and the CLI commands that do
 * not take the supervisor lock (`pause`, `resume`, `halt`, `unhalt`), all append to the journal and
 * update the integrity manifest; this is what keeps those updates from being lost.
 *
 * The mutex is a file created exclusively and removed afterwards. One left behind by a process that died
 * is taken over at once; one whose holder is alive but has not moved for two minutes is taken over too.
 * It is not re-entrant.
 *
 * @template T
 * @param {string} file path of the mutex file
 * @param {() => T} fn synchronous critical section
 * @param {{ waitMs?: number, staleMs?: number }} [options] how long to wait for the mutex, and how long a
 *   live holder may be observed unchanged before its mutex is taken over
 * @returns {T} what `fn` returned
 * @throws {RatchetError} `E_MUTEX_BUSY` when the mutex could not be had within `waitMs`
 */
export function withFileMutex(file, fn, { waitMs = MUTEX_WAIT_MS, staleMs = MUTEX_STALE_MS } = {}) {
  if (heldMutexes.has(file)) throw new Error(`withFileMutex: ${file} is already held by this process`)
  const token = randomBytes(8).toString('hex')
  const host = hostname()
  const content = `${process.pid} ${token} ${host} ${pidNamespace() ?? '-'}\n`
  ensureDir(dirname(file))
  const started = monoNow()
  let seen = null
  let seenSince = started
  let pause = 1
  while (!createMutexFile(file, content)) {
    const current = readMutex(file)
    if (current === null) continue
    const now = monoNow()
    if (current.raw !== seen) {
      seen = current.raw
      seenSince = now
    }
    const abandoned = samePidSpace(current) && (current.pid === process.pid || !pidAlive(current.pid))
    if (abandoned || now - seenSince >= staleMs) {
      breakMutex(file, current.raw)
      continue
    }
    if (now - started >= waitMs) {
      throw new RatchetError('E_MUTEX_BUSY', `${file} is held by pid ${current.pid} on ${current.host || 'an unknown host'}`, { file, holderPid: current.pid })
    }
    nap(pause)
    pause = Math.min(pause * 2, 20)
  }
  heldMutexes.add(file)
  try {
    const result = fn()
    if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
      throw new TypeError('withFileMutex: the critical section must be synchronous')
    }
    return result
  } finally {
    heldMutexes.delete(file)
    if (readMutex(file)?.token === token) {
      try {
        unlinkSync(file)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
  }
}

/**
 * @param {string} file the lock file
 * @returns {string} the mutex guarding read-modify-write of the lock file
 */
function lockMutex(file) {
  return `${file}.mutex`
}

/**
 * Read the lock file.
 * @param {string} file
 * @returns {{ raw: string, record: object | null } | null} null when there is no lock; `record` is null
 *   when the file is not a lock record (corrupt)
 */
function readLockFile(file) {
  const raw = readTextIfExists(file)
  if (raw === null) return null
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    return { raw, record: null }
  }
  const valid = isObject(value)
    && Number.isInteger(value.pid) && typeof value.token === 'string' && value.token !== ''
  if (!valid) return { raw, record: null }
  return {
    raw,
    record: {
      pid: value.pid,
      pidStartedAt: typeof value.pidStartedAt === 'string' ? value.pidStartedAt : null,
      pidNamespace: typeof value.pidNamespace === 'string' ? value.pidNamespace : null,
      mode: value.mode === 'tick' || value.mode === 'cli' ? value.mode : null,
      host: typeof value.host === 'string' ? value.host : '',
      token: value.token,
      startedAt: typeof value.startedAt === 'string' ? value.startedAt : null,
      heartbeatAt: typeof value.heartbeatAt === 'string' ? value.heartbeatAt : null,
      children: Array.isArray(value.children) ? value.children.map(Number).filter((pgid) => Number.isInteger(pgid) && pgid > 1) : [],
      childStarts: isObject(value.childStarts) ? { ...value.childStarts } : {},
    },
  }
}

/**
 * Replace the lock file's content atomically. The lock needs no durability (a power loss ends the holder
 * too), so there is no fsync.
 * @param {string} file
 * @param {object} record
 * @returns {void}
 */
function writeLockFile(file, record) {
  const temp = join(dirname(file), `.${basename(file)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  try {
    writeFileSync(temp, jsonText(record))
    renameSync(temp, file)
  } catch (error) {
    removeFile(temp)
    throw error
  }
}

/**
 * @param {object} ctx
 * @returns {{ pollMs: number, graceSeconds: number }}
 */
function timings(ctx) {
  return { pollMs: ctx.config.monitor.pollSeconds * 1000, graceSeconds: ctx.config.monitor.killGraceSeconds }
}

/**
 * The lock record of the current supervisor lock, for `status` and `doctor`.
 * @param {{ paths: { lock(): string } }} ctx
 * @returns {{ pid: number, pidStartedAt: string | null, host: string, token: string, startedAt: string | null, heartbeatAt: string | null, children: number[], childStarts: Record<string, string> } | null}
 *   null when there is no lock or the lock file is unreadable
 */
export function readLock(ctx) {
  return readLockFile(ctx.paths.lock())?.record ?? null
}

/**
 * Decide whether a lock that was just read is live or stale (section 9.1).
 *
 * @param {object} ctx
 * @param {string} file
 * @param {{ raw: string, record: object | null }} seen
 * @param {{ patient: boolean, signal?: AbortSignal | null }} options `patient`: wait the two further poll
 *   intervals an old heartbeat is given before it counts as stale
 * @returns {Promise<{ state: 'live' | 'stale' | 'changed', reason: string, holderAlive: boolean }>}
 *   `changed`: the lock was released or replaced while it was being judged. `holderAlive`: the recorded
 *   process itself still runs on this host
 */
async function judgeLock(ctx, file, seen, { patient, signal = null }) {
  const { record } = seen
  const { pollMs, graceSeconds } = timings(ctx)
  let holderAlive = false
  if (record !== null && samePidSpace(record)) {
    const info = processInfo(record.pid)
    if (!info.alive) return { state: 'stale', reason: 'pid-dead', holderAlive: false }
    if (record.pidStartedAt !== null && info.startToken !== null && info.startToken !== record.pidStartedAt) {
      return { state: 'stale', reason: 'pid-reused', holderAlive: false }
    }
    holderAlive = true
  }
  const beat = record === null || record.heartbeatAt === null ? Number.NaN : Date.parse(record.heartbeatAt)
  const age = ctx.clock.now().getTime() - beat
  const old = !Number.isFinite(beat) || age > 5 * pollMs + graceSeconds * 1000
  if (!old) return { state: 'live', reason: 'held', holderAlive }
  if (!patient) return { state: 'live', reason: 'heartbeat-old', holderAlive }
  await sleep(2 * pollMs, { signal })
  if (signal?.aborted) return { state: 'live', reason: 'aborted', holderAlive }
  const again = readLockFile(file)
  if (again === null) return { state: 'changed', reason: 'released', holderAlive }
  if (again.raw !== seen.raw) {
    const sameHolder = record !== null && again.record?.token === record.token
    return { state: sameHolder ? 'live' : 'changed', reason: sameHolder ? 'held' : 'replaced', holderAlive }
  }
  return { state: 'stale', reason: 'heartbeat', holderAlive }
}

/**
 * Kill one process: SIGCONT and SIGTERM, then SIGKILL after the grace period. Returns once it is gone.
 * @param {number} pid
 * @param {string | null} startToken the process must still have this start token to be signalled
 * @param {number} graceSeconds
 * @returns {Promise<void>}
 */
async function killProcess(pid, startToken, graceSeconds) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return
  const stillThere = () => {
    const info = processInfo(pid)
    return info.alive && (startToken === null || info.startToken === null || info.startToken === startToken)
  }
  const send = (signal) => {
    try {
      process.kill(pid, signal)
    } catch (error) {
      if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error
    }
  }
  const waitGone = async (ms) => {
    const deadline = monoNow() + ms
    let pause = 10
    while (stillThere()) {
      const left = deadline - monoNow()
      if (left <= 0) return false
      await sleep(Math.min(pause, left))
      pause = Math.min(pause * 2, 100)
    }
    return true
  }
  if (!stillThere()) return
  send('SIGCONT')
  send('SIGTERM')
  if (await waitGone(graceSeconds * 1000)) return
  send('SIGKILL')
  await waitGone(REAP_MS)
}

/**
 * Kill every child process group a lock record lists (SIGCONT, SIGTERM, SIGKILL after the grace period),
 * skipping any group id that now provably belongs to another process.
 * @param {object} ctx
 * @param {{ children: number[], childStarts: Record<string, string> }} record
 * @returns {Promise<number[]>} the group ids that were signalled or found gone
 */
async function killRecordedChildren(ctx, record) {
  const { graceSeconds } = timings(ctx)
  const mine = ownProcessGroup()
  const targets = []
  for (const pgid of new Set(record.children)) {
    if (!Number.isInteger(pgid) || pgid <= 1 || pgid === process.pid) continue
    if (pgid === mine) {
      ctx.log('warn', `not killing process group ${pgid} recorded in the stale lock: this process belongs to it`)
      continue
    }
    const recorded = record.childStarts?.[String(pgid)] ?? null
    const leader = processInfo(pgid)
    if (leader.alive && recorded !== null && leader.startToken !== null && leader.startToken !== recorded) {
      ctx.log('warn', `not killing process group ${pgid} recorded in the stale lock: the id now belongs to another process`)
      continue
    }
    targets.push(pgid)
  }
  await Promise.all(targets.map((pgid) => killGroup(pgid, graceSeconds)))
  return targets
}

/**
 * Take a stale lock out of the way: kill its holder when that is still running, kill every child group
 * it recorded, then remove the file if it is still the lock that was judged.
 * @param {object} ctx
 * @param {string} file
 * @param {{ raw: string, record: object | null }} seen
 * @param {{ holderAlive: boolean }} verdict
 * @returns {Promise<boolean>} false when the lock changed hands meanwhile and was left alone
 */
async function removeStaleLock(ctx, file, seen, verdict) {
  const { record } = seen
  if (record !== null && samePidSpace(record)) {
    if (verdict.holderAlive) await killProcess(record.pid, record.pidStartedAt, timings(ctx).graceSeconds)
    // The holder may have recorded another child between the read and its death.
    const latest = readLockFile(file)?.record
    const last = latest && latest.token === record.token ? latest : record
    await killRecordedChildren(ctx, {
      children: [...record.children, ...last.children],
      childStarts: { ...record.childStarts, ...last.childStarts },
    })
  }
  return withFileMutex(lockMutex(file), () => {
    const now = readLockFile(file)
    if (now === null) return true
    const same = record === null ? now.raw === seen.raw : now.record?.token === record.token
    if (!same) return false
    removeFile(file)
    return true
  })
}

/**
 * @param {object | null} holder a lock record
 * @returns {string} who holds the lock, for a message
 */
function describeHolder(holder) {
  if (holder === null || holder === undefined) return 'an unknown process (the lock file is unreadable)'
  const since = holder.startedAt ? ` since ${holder.startedAt}` : ''
  const beat = holder.heartbeatAt ? `, last heartbeat ${holder.heartbeatAt}` : ''
  return `pid ${holder.pid} on ${holder.host || 'an unknown host'}${since}${beat}`
}

/**
 * Build the handle of a lock this process holds.
 * @param {object} ctx
 * @param {string} file
 * @param {object} record the record this process created
 * @param {{ replaced: object | null, onLost: ((error: RatchetError) => void) | null }} options
 * @returns {object} the handle documented at `acquireLock`
 */
function createHandle(ctx, file, record, { replaced, onLost }) {
  const children = new Map()
  let state = 'held'
  let timer = null
  let handle = null

  const lostError = (found) =>
    new RatchetError(
      'E_LOCK_LOST',
      found ? `the supervisor lock is no longer this process's: it is held by ${describeHolder(found)}` : 'the supervisor lock is no longer this process\'s: the lock file is gone',
      { token: record.token, holder: found ?? null },
    )

  const markLost = (error) => {
    if (state !== 'held') return
    state = 'lost'
    clearInterval(timer)
    if (!onLost) return
    try {
      onLost(error)
    } catch (callbackError) {
      ctx.log('error', `the lock's onLost callback failed: ${callbackError?.message ?? callbackError}`)
    }
  }

  /** Rewrite the lock file with the current heartbeat and children, after confirming the token. */
  const write = () => {
    withFileMutex(lockMutex(file), () => {
      const found = readLockFile(file)
      if (found === null || found.record?.token !== record.token) throw lostError(found?.record ?? null)
      record.heartbeatAt = ctx.clock.iso()
      const starts = {}
      for (const [pgid, started] of children) {
        if (started !== null) starts[String(pgid)] = started
      }
      writeLockFile(file, { ...record, children: [...children.keys()], childStarts: starts })
    })
  }

  const writeOrMarkLost = () => {
    try {
      write()
    } catch (error) {
      if (isRatchetError(error, 'E_LOCK_LOST')) markLost(error)
      throw error
    }
  }

  handle = {
    token: record.token,
    pid: record.pid,
    file,
    startedAt: record.startedAt,
    replaced,
    /** @returns {number[]} the recorded child process-group ids */
    children: () => [...children.keys()],
    /** @returns {boolean} whether this handle has not been released and the lock file still carries its token */
    isHeld: () => state === 'held' && readLockFile(file)?.record?.token === record.token,
    addChild(pgid) {
      if (!Number.isInteger(pgid) || pgid <= 1) throw new TypeError(`lock.addChild: not a process-group id: ${JSON.stringify(pgid)}`)
      if (state !== 'held') throw lostError(readLockFile(file)?.record ?? null)
      children.set(pgid, processInfo(pgid).startToken)
      writeOrMarkLost()
    },
    removeChild(pgid) {
      if (!children.delete(pgid) || state !== 'held') return
      try {
        writeOrMarkLost()
      } catch (error) {
        if (!isRatchetError(error, 'E_LOCK_LOST')) throw error
      }
    },
    confirm() {
      const found = state === 'released' ? null : readLockFile(file)
      if (state !== 'released' && found !== null && found.record?.token === record.token) return true
      const error = state === 'released'
        ? new RatchetError('E_LOCK_LOST', 'the supervisor lock was already released by this process', { token: record.token, holder: null })
        : lostError(found?.record ?? null)
      markLost(error)
      throw error
    },
    heartbeat() {
      if (state !== 'held') return false
      try {
        writeOrMarkLost()
        return true
      } catch (error) {
        if (isRatchetError(error, 'E_LOCK_LOST')) return false
        throw error
      }
    },
    async killChildren(graceSeconds = timings(ctx).graceSeconds) {
      await Promise.all([...children.keys()].map((pgid) => killGroup(pgid, graceSeconds)))
    },
    release() {
      if (state === 'released') return false
      clearInterval(timer)
      state = 'released'
      if (ctx.lock === handle) ctx.lock = null
      return withFileMutex(lockMutex(file), () => {
        const found = readLockFile(file)
        if (found === null || found.record?.token !== record.token) throw lostError(found?.record ?? null)
        removeFile(file)
        return true
      })
    },
  }

  timer = setInterval(() => {
    try {
      handle.heartbeat()
    } catch (error) {
      ctx.log('warn', `the lock heartbeat could not be written: ${error?.message ?? error}`)
    }
  }, Math.max(10, timings(ctx).pollMs))
  timer.unref()
  return handle
}

/**
 * Try once to take the supervisor lock (section 9.1).
 *
 * The lock file is created exclusively with a fresh random token. If a lock exists it is judged:
 *
 * - live: not acquired.
 * - stale because its process is gone, or its pid now belongs to another process: replaced, by any
 *   command, after killing every child process group it recorded.
 * - heartbeat older than 5 poll intervals plus the kill grace: with `mode: "tick"` the caller waits two
 *   further poll intervals; if the heartbeat has still not advanced the holder is killed (when it is on
 *   this host and alive), its recorded children are killed, and the lock is replaced. With `mode: "cli"`
 *   such a lock is never replaced (a CLI command never replaces a lock whose pid is alive) and counts as
 *   held.
 *
 * On success `ctx.lock` is set to the handle, which refreshes `heartbeatAt` every `monitor.pollSeconds`:
 *
 * - `token`, `pid`, `file`, `startedAt`, `replaced` (the record of the stale lock this one replaced, or null)
 * - `addChild(pgid)`: record a child process group immediately after its spawn; throws `E_LOCK_LOST`
 *   when the lock is no longer this process's
 * - `removeChild(pgid)`: forget it; never throws for a lost lock
 * - `children()`: the recorded ids
 * - `confirm()`: re-read the lock file and compare the token; returns true or throws `E_LOCK_LOST`. Call
 *   it before every ledger write, every ref update and before releasing
 * - `isHeld()`: the same check without throwing
 * - `heartbeat()`: refresh `heartbeatAt` now; false when the lock is lost
 * - `killChildren(graceSeconds?)`: kill every recorded child group
 * - `release()`: confirm the token, remove the lock file, stop the heartbeat and reset `ctx.lock`; throws
 *   `E_LOCK_LOST` (after stopping the heartbeat) when the file no longer carries the token; returns
 *   false when already released
 *
 * @param {{ paths: { lock(): string }, config: { monitor: { pollSeconds: number, killGraceSeconds: number } }, clock: { now(): Date, iso(): string }, log: (level: string, message: string) => void, lock: object | null }} ctx
 * @param {{ mode?: 'tick' | 'cli', signal?: AbortSignal | null, onLost?: ((error: RatchetError) => void) | null }} [options]
 *   `onLost` is called once when the heartbeat or a check finds that the lock is no longer held
 * @returns {Promise<{ acquired: true, lock: object, replaced: object | null } | { acquired: false, holder: object | null, reason: string }>}
 */
export async function acquireLock(ctx, { mode = 'cli', signal = null, onLost = null } = {}) {
  if (mode !== 'tick' && mode !== 'cli') throw new TypeError('acquireLock: mode must be "tick" or "cli"')
  if (ctx.lock) throw new Error('acquireLock: this context already holds the lock')
  const file = ctx.paths.lock()
  ensureDir(dirname(file))
  ownStartToken ??= processInfo(process.pid).startToken
  let replaced = null
  for (let round = 0; round < ACQUIRE_ROUNDS; round++) {
    const seen = readLockFile(file)
    if (seen === null) {
      const now = ctx.clock.iso()
      const record = {
        pid: process.pid,
        pidStartedAt: ownStartToken,
        pidNamespace: pidNamespace(),
        host: hostname(),
        mode,
        token: randomBytes(16).toString('hex'),
        startedAt: now,
        heartbeatAt: now,
        children: [],
        childStarts: {},
      }
      if (!createExclusive(file, jsonText(record))) continue
      const lock = createHandle(ctx, file, record, { replaced, onLost })
      ctx.lock = lock
      return { acquired: true, lock, replaced }
    }
    const verdict = await judgeLock(ctx, file, seen, { patient: mode === 'tick', signal })
    if (verdict.state === 'changed') continue
    if (verdict.state === 'live') return { acquired: false, holder: seen.record, reason: verdict.reason }
    if (await removeStaleLock(ctx, file, seen, verdict)) replaced = seen.record ?? { corrupt: true, children: [], childStarts: {} }
  }
  return { acquired: false, holder: readLockFile(file)?.record ?? null, reason: 'contended' }
}

/**
 * The directory of the files that say which commands wait for the lock (section 10.2): `waiting/` beside
 * the lock file, in the state directory.
 * @param {{ paths: { lock(): string } }} ctx
 * @returns {string}
 */
function waitingDir(ctx) {
  return join(dirname(ctx.paths.lock()), 'waiting')
}

/**
 * Start saying that this process waits for the lock: write `waiting/<pid>.json`
 * `{ pid, pidStartedAt, command, since }`, and remove the files of waiting processes that are gone. These
 * files are for the progress page only; nothing decides on them, so a failure to write one is logged
 * and the wait goes on.
 * @param {object} ctx
 * @param {string | null} command what is waiting, for example `review ack`
 * @returns {string | null} the file written, or null
 */
export function announceWaiting(ctx, command) {
  const dir = waitingDir(ctx)
  const file = join(dir, `${process.pid}.json`)
  try {
    ensureDir(dir)
    for (const name of readdirSync(dir)) {
      const found = /^(\d+)\.json$/.exec(name)
      if (found !== null && Number(found[1]) !== process.pid && !pidAlive(Number(found[1]))) removeFile(join(dir, name))
    }
    ownStartToken ??= processInfo(process.pid).startToken
    writeAtomic(file, jsonText({ pid: process.pid, pidStartedAt: ownStartToken, command: command ?? null, since: ctx.clock.iso() }))
    return file
  } catch (error) {
    ctx.log('warn', `the waiting file ${file} could not be written: ${error.message}`)
    return null
  }
}

/**
 * Take the supervisor lock, waiting for a live holder to finish: the helper for state-changing CLI
 * commands, which never proceed without the lock.
 *
 * While a `cli` caller waits, `waiting/<pid>.json` in the state directory says so (section 10.2); it is
 * removed when the wait ends, however it ends.
 *
 * @param {object} ctx as for `acquireLock`
 * @param {{ waitSeconds?: number, mode?: 'tick' | 'cli', signal?: AbortSignal | null, onLost?: ((error: RatchetError) => void) | null, onWait?: ((holder: object | null, waitSeconds: number) => void) | null, command?: string | null, announce?: boolean }} [options]
 *   `announce` (default true): a CLI wait writes `waiting/<pid>.json`; false when the caller keeps its own
 *   `waitSeconds` is the `--wait` value (default 30; 0 tries once); `onWait` is called once, the first time
 *   the lock is found busy and there is time left to wait; `command` names the waiting command in the
 *   waiting file
 * @returns {Promise<object>} the lock handle (also set as `ctx.lock`)
 * @throws {RatchetError} `E_LOCK_BUSY` naming the holder when the lock could not be had in time
 */
export async function waitForLock(ctx, { waitSeconds = 30, mode = 'cli', signal = null, onLost = null, onWait = null, command = null, announce = true } = {}) {
  if (typeof waitSeconds !== 'number' || !Number.isFinite(waitSeconds) || waitSeconds < 0) {
    throw new RatchetError('E_USAGE_WAIT', `--wait must be a non-negative number of seconds, got ${JSON.stringify(waitSeconds)}`, { waitSeconds })
  }
  const deadline = monoNow() + waitSeconds * 1000
  let announced = false
  let waitingFile = null
  try {
    for (;;) {
      const attempt = await acquireLock(ctx, { mode, signal, onLost })
      if (attempt.acquired) return attempt.lock
      const left = deadline - monoNow()
      if (left <= 0 || signal?.aborted) {
        throw new RatchetError(
          'E_LOCK_BUSY',
          `the supervisor lock is held by ${describeHolder(attempt.holder)}; gave up after waiting ${waitSeconds} s`,
          { holder: attempt.holder, holderPid: attempt.holder?.pid ?? null, waitSeconds },
        )
      }
      if (!announced) {
        announced = true
        if (mode === 'cli' && announce) waitingFile = announceWaiting(ctx, command)
        if (onWait !== null) onWait(attempt.holder, waitSeconds)
      }
      await sleep(Math.min(left, WAIT_POLL_MS), { signal })
    }
  } finally {
    if (waitingFile !== null) {
      try {
        removeFile(waitingFile)
      } catch (error) {
        ctx.log('warn', `the waiting file ${waitingFile} could not be removed: ${error.message}`)
      }
    }
  }
}

/**
 * Release the lock a context holds, if any.
 * @param {{ lock: { release(): boolean } | null }} ctx
 * @returns {boolean} true when a lock was released
 * @throws {RatchetError} `E_LOCK_LOST` when the lock file no longer carries this process's token
 */
export function releaseLock(ctx) {
  return ctx.lock ? ctx.lock.release() : false
}

/**
 * Look at the supervisor lock without taking it, for `status` and `doctor`.
 * @param {object} ctx as for `acquireLock`
 * @param {{ patient?: boolean, signal?: AbortSignal | null }} [options] `patient`: give an old heartbeat
 *   its two further poll intervals before calling the lock stale (default false: an old heartbeat counts
 *   as live)
 * @returns {Promise<{ state: 'free' | 'live' | 'stale', holder: object | null, reason: string }>}
 */
export async function inspectLock(ctx, { patient = false, signal = null } = {}) {
  const file = ctx.paths.lock()
  for (let round = 0; round < ACQUIRE_ROUNDS; round++) {
    const seen = readLockFile(file)
    if (seen === null) return { state: 'free', holder: null, reason: 'no-lock' }
    const verdict = await judgeLock(ctx, file, seen, { patient, signal })
    if (verdict.state !== 'changed') return { state: verdict.state, holder: seen.record, reason: verdict.reason }
  }
  return { state: 'live', holder: readLockFile(file)?.record ?? null, reason: 'contended' }
}
