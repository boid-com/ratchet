import { withFileMutex } from './lock.mjs'
/** Host-side cgroup jobs. A lease guardian bounds detached descendants after supervisor loss. */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync, existsSync, readdirSync, renameSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Host-wide leases of standing jobs (FLOW.md F9.1), shared by every package: a scheduled suite (FL-11)
 * and a batch run take `suite`, a measurement (FL-8) takes `measure`. Each has one slot: two holders never
 * overlap on a host.
 */
export const LEASE_MEASURE = 'measure'

/**
 * The lease configuration of a job lease, for `acquireResourceLease`: under `execution.leaseRoot` when it is
 * set, else under `$XDG_CACHE_HOME/ratchet/leases`; null when neither is set. There is deliberately no
 * fallback to `~/.cache/ratchet`: on this machine that is a live run's area, and a test or a sandbox must
 * never write there (a job that names a lease without a root does not run).
 * @param {object} config
 * @param {'suite' | 'measure'} name
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ key: string, leaseRoot: string, slots: 1, leaseSeconds: number } | null}
 */
export function jobLease(config, name, env = process.env) {
  const root = config.execution.leaseRoot || (env.XDG_CACHE_HOME ? join(env.XDG_CACHE_HOME, 'ratchet', 'leases') : '')
  return root === '' ? null : { key: `ratchet-job-lease:${name}`, leaseRoot: root, slots: 1, leaseSeconds: 30 }
}

/** Whether a measurement holds its lease now on this host (FL-8: dispatch waits while one runs). */
export function measureLeaseHeld(config, env = process.env) {
  const lease = jobLease(config, LEASE_MEASURE, env)
  if (lease === null) return false
  const file = join(lease.leaseRoot, createHash('sha256').update(lease.key).digest('hex'), '0', 'owner.json')
  try {
    const owner = JSON.parse(readFileSync(file, 'utf8'))
    process.kill(owner.pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** How often a waiting job looks at the pool: every `POLL_FIRST_MS` at first, slowing to every `POLL_MAX_MS`. */
const POLL_FIRST_MS = 50
const POLL_MAX_MS = 500

/**
 * Wait `ms`, or until the signal aborts.
 * @param {number} ms
 * @param {AbortSignal | null} signal
 * @returns {Promise<void>}
 */
function napOrAbort(ms, signal) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

/** How long past its own time limit a holder may keep a slot before a waiting job takes the pool for stuck. */
export const OVERDUE_GRACE_MS = 60_000

/** How long a job's notice that it waits to change the pool's settings stands when it is not renewed. */
export const CHANGE_NOTICE_MS = 5_000

/**
 * The notice of a job that waits to change the pool's settings (`change.json`: `{ policy, token, pid, at }`), or null
 * when there is none that stands: none, one for the settings the pool has, one not renewed within `CHANGE_NOTICE_MS`,
 * or one whose process is gone. Call inside the pool's mutex.
 * @param {string} root the pool's directory
 * @param {string | null} current the pool's settings (`policy.json`)
 * @returns {{ policy: string, token: string, pid: number, at: number } | null}
 */
function standingChange(root, current) {
  let notice
  try {
    notice = JSON.parse(readFileSync(join(root, 'change.json'), 'utf8'))
  } catch {
    return null
  }
  if (notice?.policy === current || !Number.isFinite(notice?.at) || Date.now() - notice.at > CHANGE_NOTICE_MS) return null
  try {
    process.kill(notice.pid, 0)
  } catch (error) {
    if (error.code === 'ESRCH') return null
  }
  return notice
}

/**
 * The settings of a pool that every job in it must agree on, as `policy.json` holds them.
 * @param {object} config `execution`, or a job lease
 * @returns {string}
 */
function policyOf(config) {
  return JSON.stringify({ slots: config.slots, memoryMiB: config.memoryMiB ?? 0, memoryBudgetMiB: config.memoryBudgetMiB ?? 0, backend: config.backend ?? 'process' })
}

/**
 * The slots of a pool that are held now, after the slots of owners that are gone were given up: the owner of a slot
 * whose process no longer exists is marked (`deadSince`) and its slot removed once its lease has run out, so a
 * detached job it left has been stopped by its guardian. Call inside the pool's mutex.
 * @param {string} root the pool's directory
 * @returns {{ slot: string, owner: object | null }[]} `owner`: null for a record that cannot be read (being written)
 */
function heldSlots(root) {
  const held = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue
    const dir = join(root, entry.name), file = join(dir, 'owner.json')
    let owner = null
    // A partially written owner is not evidence of a dead process; leave it alone.
    try {
      owner = JSON.parse(readFileSync(file))
      if (Number.isInteger(owner.pid) && owner.pid > 1) {
        try { process.kill(owner.pid, 0) } catch (e) {
          if (e.code === 'ESRCH' && JSON.parse(readFileSync(file)).token === owner.token) {
            if (!owner.deadSince) {
              owner = { ...owner, deadSince: Date.now() }
              writeFileSync(file, JSON.stringify(owner), { mode: 0o600 })
            } else if (Date.now() - owner.deadSince > ((owner.leaseSeconds ?? 0) + 3) * 1000) {
              rmSync(dir, { recursive: true, force: true })
              continue
            }
          }
        }
      }
    } catch {}
    held.push({ slot: entry.name, owner })
  }
  return held
}

/**
 * Whether a held slot will be given up without anybody's help: its owner is gone and its lease is running out, or its
 * job is still within the time it said it may take (`holdSeconds` from `since`, and a grace). A record without those
 * (one being written, or one of an older release) says nothing, and counts as not.
 * @param {{ owner: object | null }} held
 * @returns {boolean}
 */
function withinItsTime({ owner }) {
  if (owner === null) return false
  if (owner.deadSince) return true
  return Number.isFinite(owner.since) && Number.isFinite(owner.holdSeconds) && Date.now() <= owner.since + owner.holdSeconds * 1000 + OVERDUE_GRACE_MS
}

/**
 * Take a slot of the job pool `config.key` names; resolves to the function that gives it back. Shared across supervisor
 * processes and runner aliases on this host. Never steals a live lease.
 *
 * RR-13, how long a job waits: a slot that is not free is waited for. The wait is not the job's own time: it goes on
 * while every held slot is one that will be given up by itself (`withinItsTime`), and ends in an error only after
 * `timeoutSec` when some holder is past its time, which is a pool that is stuck and not one that is busy. (Before, the
 * wait ended after the job's own time limit: a five-minute setup behind a thirteen-minute suite was an `infra` attempt.)
 *
 * RR-12, other settings: `policy.json` holds the settings of the jobs in the pool (slots, memory, backend). A job with
 * other settings does not join them. It waits like any job until no slot is held, then the pool takes its settings:
 * at no moment do jobs admitted under two settings hold slots together. While it waits it says so (`change.json`,
 * renewed at every look), and a job under the pool's settings takes no new slot meanwhile, so the pool empties within
 * the time its holders said they need and the change cannot be starved by jobs that keep overlapping. (Before, it failed
 * at once and for as long as the file stayed: changing `execution.slots` on a live run failed every job, coach and
 * manager call.) The notice stands only while every holder is within its time: behind one that is stuck the pool would
 * not empty, so there is no notice, the pool's jobs go on using its free slots, and the change fails at its time limit
 * as before. A pool whose slots are held while no settings are recorded is waited for the same way.
 *
 * @param {object} config `execution` (or a job lease): `key`, `leaseRoot`, `slots`, `memoryMiB`, `memoryBudgetMiB`,
 *   `backend`, `leaseSeconds`. Without a `key` there is no pool: nothing is taken
 * @param {{ signal?: AbortSignal | null, timeoutSec?: number, holdSec?: number }} [options] `timeoutSec`: how long a
 *   stuck pool is waited for; `holdSec`: the longest the job may hold the slot (default `timeoutSec`), written into the
 *   slot for the jobs that wait behind it
 * @returns {Promise<() => void>}
 * @throws {Error} "resource admission cancelled" when the signal aborts; "resource capacity wait expired ..." or
 *   "resource pool settings differ ..." when the pool is stuck
 */
export async function acquireResourceLease(config, { signal = null, timeoutSec = 300, holdSec = timeoutSec } = {}) {
  if (!config?.key) return () => {}
  const root = join(config.leaseRoot || join(homedir(), '.cache', 'ratchet', 'leases'), createHash('sha256').update(config.key).digest('hex'))
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const started = Date.now()
  const deadline = started + timeoutSec * 1000
  const token = randomUUID()
  const policy = policyOf(config)
  // A wait can now last as long as a job runs: look often at first, then twice a second.
  let pause = POLL_FIRST_MS
  const changeFile = join(root, 'change.json')
  const atomically = (file, text) => {
    const next = `${file}.${token}`
    writeFileSync(next, text, { mode: 0o600 })
    renameSync(next, file)
  }
  let noticed = false
  try {
    while (!signal?.aborted) {
      const look = withFileMutex(root + '.mutex', () => {
        const policyFile = join(root, 'policy.json')
        const current = existsSync(policyFile) ? readFileSync(policyFile, 'utf8') : null
        const held = heldSlots(root)
        const change = standingChange(root, current)
        if (current !== policy) {
          if (held.length > 0) {
            // Jobs hold slots under other settings: wait until they have all ended, and say so meanwhile; but only
            // while each will end by itself. Behind a holder that is stuck the pool would not empty, and jobs under its
            // settings must not be kept from its free slots for nothing: no notice then, and this job fails at its
            // time limit as it did before.
            const mine = change === null || change.token === token
            if (mine && held.every(withinItsTime)) {
              atomically(changeFile, JSON.stringify({ policy, token, pid: process.pid, at: Date.now() }))
              noticed = true
            } else if (mine && noticed) {
              rmSync(changeFile, { force: true })
              noticed = false
            }
            return { held, differs: current ?? 'no recorded settings' }
          }
          atomically(policyFile, policy)
          if (change === null || change.policy === policy) rmSync(changeFile, { force: true })
          noticed = false
        } else if (change !== null) {
          // Another job waits for the pool to empty, to change its settings: take no new slot until it has.
          return { held, yields: true }
        }
        // This job's notice is no longer needed (another job changed the pool to the same settings meanwhile).
        if (noticed) {
          try { if (JSON.parse(readFileSync(changeFile, 'utf8')).token === token) rmSync(changeFile, { force: true }) } catch {}
          noticed = false
        }
        for (let slot = 0; slot < config.slots; slot++) {
          const dir = join(root, String(slot)), file = join(dir, 'owner.json')
          try { mkdirSync(dir, { mode: 0o700 }) } catch (error) {
            if (error.code !== 'EEXIST') throw error
            continue
          }
          try { writeFileSync(file, JSON.stringify({ token, pid: process.pid, leaseSeconds: config.leaseSeconds ?? 0, since: Date.now(), holdSeconds: holdSec }), { mode: 0o600 }) }
          catch (error) { rmSync(dir, { recursive: true, force: true }); throw error }
          return { release: () => withFileMutex(root + '.mutex', () => { try { if (JSON.parse(readFileSync(file)).token === token) rmSync(dir, { recursive: true, force: true }) } catch {} }) }
        }
        return { held }
      })
      if (look.release !== undefined) return look.release
      if (Date.now() >= deadline && !look.held.every(withinItsTime)) {
        const waited = Math.round((Date.now() - started) / 1000)
        if (look.yields === true) {
          throw new Error(`resource capacity wait expired: waited ${waited} s behind a job that is changing the pool's settings, and a job holds a slot past its own time limit`)
        }
        if (look.differs !== undefined) {
          throw new Error(`resource pool settings differ: after ${waited} s jobs still hold slots under ${look.differs}, one of them past its own time limit, and this job has ${policy}; the pool takes new settings once no slot is held. All participants that share an execution.key must use the same reservations`)
        }
        throw new Error(`resource capacity wait expired: no slot of ${config.slots} became free in ${waited} s, and a job holds one past its own time limit`)
      }
      await napOrAbort(pause, signal)
      pause = Math.min(POLL_MAX_MS, Math.ceil(pause * 1.25))
    }
    throw new Error('resource admission cancelled')
  } finally {
    // A job that stops waiting withdraws its notice, so the jobs under the pool's settings go on at once. Best effort:
    // a notice left behind lapses by itself (CHANGE_NOTICE_MS), and nothing here may hide this job's own result.
    if (noticed) {
      try {
        withFileMutex(root + '.mutex', () => {
          try { if (JSON.parse(readFileSync(changeFile, 'utf8')).token === token) rmSync(changeFile, { force: true }) } catch {}
        })
      } catch {}
    }
  }
}

function control(args) {
  return new Promise((resolve) => {
    const child = spawn('systemctl', ['--user', ...args], { stdio: ['ignore', 'pipe', 'ignore'] })
    let text = ''
    child.stdout.on('data', (chunk) => { text = (text + chunk).slice(-4096) })
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    child.once('error', () => { clearTimeout(timer); resolve({ code: null, text }) })
    child.once('close', (code) => { clearTimeout(timer); resolve({ code, text: text.trim() }) })
  })
}

/**
 * The first part of a unit's name: `RATCHET_UNIT_PREFIX` when it is a plain lower-case name (Ratchet's own test
 * runner sets `ratchet-test`, so the units its tests start are told apart from a real run's), else `ratchet`.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function unitPrefix(env = process.env) {
  const given = env.RATCHET_UNIT_PREFIX ?? ''
  return /^[a-z][a-z0-9-]{0,39}$/.test(given) ? given : 'ratchet'
}

export function prepareResourceJob({ argv, cwd, env, timeoutMs, limits }) {
  if (!limits || limits.backend === 'process') return null
  if (process.platform !== 'linux') throw new Error('systemd resource isolation requires Linux; no unbounded fallback')
  if (!(timeoutMs > 0)) throw new Error('resource-isolated jobs require a deadline')
  const id = `${unitPrefix()}-${randomUUID()}`
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-job-'))
  const spec = join(dir, 'spec.json'), lease = join(dir, 'lease')
  writeFileSync(spec, JSON.stringify({ argv, cwd, env, lease, leaseSeconds: limits.leaseSeconds }), { mode: 0o600 })
  const heartbeat = () => writeFileSync(lease, String(Date.now()), { mode: 0o600 })
  heartbeat()
  const timer = setInterval(() => { try { heartbeat() } catch {} }, Math.max(100, limits.leaseSeconds * 1000 / 4))
  timer.unref()
  const properties = ['KillMode=control-group', `RuntimeMaxSec=${Math.ceil(timeoutMs / 1000)}`, 'TimeoutStopSec=2', 'OOMPolicy=kill']
  if (limits.memoryMiB > 0) properties.push(`MemoryMax=${limits.memoryMiB}M`, 'MemorySwapMax=0')
  if (limits.maxProcesses > 0) properties.push(`TasksMax=${limits.maxProcesses}`)
  if (limits.cpuPercent > 0) properties.push(`CPUQuota=${limits.cpuPercent}%`)
  return {
    id,
    argv: ['systemd-run', '--user', '--quiet', '--pipe', '--wait', '--collect', `--unit=${id}`, `--description=ratchet job in ${cwd}`, ...properties.flatMap((p) => ['--property', p]),
      process.execPath, fileURLToPath(new URL('../bin/job-guardian.mjs', import.meta.url)), spec],
    async cleanup() {
      clearInterval(timer)
      await control(['stop', `${id}.service`])
      const state = await control(['show', `${id}.service`, '--property=ActiveState', '--value'])
      const gone = state.code === 0 && ['inactive', 'failed'].includes(state.text)
      // Keep lease/spec if cleanup is uncertain: the guardian will expire and the record diagnoses it.
      if (gone) rmSync(dir, { recursive: true, force: true })
      return { id, backend: 'systemd', gone, state: state.text }
    },
  }
}
