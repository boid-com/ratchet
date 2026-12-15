/**
 * Standing jobs (FLOW.md F9): work the supervisor runs outside tries and outside the worker slots, on a
 * trigger: a preview that always serves the newest accepted build, a slow suite on the hour (FL-11), a
 * measurement against a bound (FL-8).
 *
 * The locked cycle only decides which jobs are due (`startDueJobs`) and starts each as a detached process
 * (`ratchet jobs run <id> …`) in its own session, never one of the lock's children. That process
 * (`runJob`) takes no supervisor lock: it holds the job's own lock, exports the commit into the job's work
 * directory, runs the command confined to its own directories, and journals `job.start` and `job.end`.
 * A job never writes the ledger and never changes the repository. Only the cycle acts on a result, from
 * the journal (`unconsumedJobEnds`, `markJobConsumed`), never from the run directory, which is not sealed.
 *
 * The runner trusts nothing the job can write. A confined command may write only its own checkout or
 * build, its home and cache, and its run's `out/` directory. The runner's own files (the job's lock, a
 * preview's `current.json` and forwarder pid, a run's `job.json` and logs) sit beside those, where the
 * command can neither write nor plant a link, and a process is signalled only while its pid still names
 * the process the runner started.
 */
import { spawn, spawnSync } from 'node:child_process'
import {
  closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { request } from 'node:http'
import { connect, createServer } from 'node:net'
import { loadavg } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RatchetError } from './errors.mjs'
import { childEnv, groupAlive, killGroup, runCommand } from './exec.mjs'
import { exists } from './fsx.mjs'
import { loadTasks } from './ledger.mjs'
import { processInfo, withFileMutex } from './lock.mjs'
import { acquireResourceLease, jobLease } from './resources.mjs'
import { loadState, updateState } from './state.mjs'

/** The kinds this package runs itself; FL-8 and FL-11 add theirs with `registerJobKind`. */
export const JOB_KINDS = Object.freeze(['preview', 'command'])
const DEFAULT_TIMEOUT_SEC = 1800
const DEFAULT_START_SEC = 60
const DEFAULT_DRAIN_SEC = 30
/** Runs kept per job; older run directories are removed by the next run. */
export const KEEP_RUNS = 20
const LOAD_SAMPLE_MS = 5000
const RATCHET_BIN = fileURLToPath(new URL('../bin/ratchet.mjs', import.meta.url))
const FORWARDER = fileURLToPath(new URL('../bin/job-forward.mjs', import.meta.url))

const contributed = new Map()

/**
 * Add a kind of job from another package (FL-8 `budget`, FL-11 `suite`).
 * @param {string} kind
 * @param {{ jobs?: (config: object) => Record<string, object>, env?: (job: object, ctx: object) => Record<string, string>,
 *   end?: (run: { job: object, n: number, runDir: string, commit: string, outcome: object }) => object }} handler
 *   `jobs` derives the kind's jobs from the configuration; `env` adds environment to a run; `end` runs in
 *   the job's process after its command and returns fields for `job.end`. It is also given `outDir`, the
 *   command's `RATCHET_JOB_OUT`: what is there was written by the job, so `end` reads it with
 *   `readJobOutput` and records it; it never decides on it.
 */
export function registerJobKind(kind, handler) {
  if (JOB_KINDS.includes(kind)) throw new TypeError(`registerJobKind: ${kind} is a built-in kind`)
  contributed.set(kind, handler)
}

/**
 * Every declared job, by id: those of `config.jobs` and those the registered kinds derive from their own
 * declarations, each with its defaults filled in.
 * @param {object} config
 * @returns {Record<string, object>}
 * @throws {RatchetError} `E_CONFIG_JOB` when two declarations give the same id
 */
export function declaredJobs(config) {
  const jobs = {}
  for (const [id, job] of Object.entries(config.jobs ?? {})) jobs[id] = withDefaults(id, job)
  for (const [kind, handler] of contributed) {
    for (const [id, job] of Object.entries(handler.jobs?.(config) ?? {})) {
      if (Object.hasOwn(jobs, id)) throw new RatchetError('E_CONFIG_JOB', `job ${JSON.stringify(id)} is declared twice (in jobs and by the ${kind} kind)`, { id, kind })
      jobs[id] = withDefaults(id, { ...job, kind })
    }
  }
  return jobs
}

function withDefaults(id, job) {
  const base = {
    id, kind: job.kind, on: job.on, cmd: job.cmd ?? '', timeoutSec: job.timeoutSec ?? DEFAULT_TIMEOUT_SEC, lease: job.lease ?? null,
    env: job.env ?? {}, confine: job.confine ?? true,
  }
  if (job.kind !== 'preview') return base
  return { ...base, serve: job.serve, port: job.port, health: job.health ?? '/', startSec: job.startSec ?? DEFAULT_START_SEC, drainSec: job.drainSec ?? DEFAULT_DRAIN_SEC }
}

const everyMs = (every) => Number(every.slice(0, -1)) * (every.endsWith('h') ? 3_600_000 : 60_000)

/**
 * The trigger that makes a job due now, or null.
 * @param {object} job
 * @param {{ commit: string, at: string, accepted: number } | null} last what the cycle recorded when it last started the job
 * @param {{ integration: string | null, now: number, accepted: number }} facts the tip, the time, accepted tasks so far
 * @returns {'integration-moved' | 'schedule' | 'accepted' | null}
 */
export function dueTrigger(job, last, { integration, now, accepted }) {
  for (const on of job.on) {
    if (on === 'integration-moved' && integration && last?.commit !== integration) return 'integration-moved'
    if (on?.every && (last === null || now - Date.parse(last.at) >= everyMs(on.every))) return 'schedule'
    if (on?.accepted && accepted - (last?.accepted ?? 0) >= on.accepted) return 'accepted'
  }
  return null
}

/** Update the cycle's record of jobs in `state.json` (the lock holder's) and in the caller's copy. */
function changeJobs(ctx, state, change) {
  updateState(ctx, (stored) => {
    stored.jobs ??= {}
    change(stored.jobs)
  })
  if (state) {
    state.jobs ??= {}
    change(state.jobs)
  }
}

/**
 * The cycle's part: start every job that is due, each as a detached process, and revive a preview that
 * no longer answers. Cheap when no job is declared. Never while the supervisor is paused or halted.
 * @param {object} ctx a context holding the supervisor lock
 * @param {object} state the cycle's state
 * @param {{ tasks?: object[] }} [options]
 * @returns {Promise<{ id: string, trigger: string }[]>} what was started
 */
export async function startDueJobs(ctx, state, { tasks = null } = {}) {
  const jobs = Object.values(declaredJobs(ctx.config))
  if (jobs.length === 0 || exists(ctx.paths.pause()) || exists(ctx.paths.halt())) return []
  const now = ctx.clock.now().getTime()
  const accepted = (tasks ?? loadTasks(ctx)).filter((task) => task.accepted).length
  const started = []
  for (const job of jobs) {
    const last = state.jobs?.launched?.[job.id] ?? null
    const trigger = dueTrigger(job, last, { integration: state.integration, now, accepted })
    if (trigger === null) {
      if (job.kind === 'preview' && readCurrent(ctx, job.id) !== null && !jobRunning(ctx, job.id) && !(await answers(job))) {
        launchJob(ctx, { id: job.id, trigger: 'revive' })
        started.push({ id: job.id, trigger: 'revive' })
      }
      continue
    }
    if (jobRunning(ctx, job.id)) {
      ctx.journal.append('job.skipped', { id: job.id, trigger, reason: 'running' })
      continue
    }
    const commit = state.integration
    launchJob(ctx, { id: job.id, trigger, commit })
    changeJobs(ctx, state, (jobsState) => {
      jobsState.launched ??= {}
      jobsState.launched[job.id] = { commit, at: ctx.clock.iso(), accepted, trigger }
    })
    started.push({ id: job.id, trigger })
  }
  return started
}

/**
 * Start `ratchet jobs run` for a job as a detached process in its own session: it outlives the cycle, and
 * nothing that stops the cycle or recovers its lock stops it.
 * @returns {number} the process id
 */
export function launchJob(ctx, { id, trigger, commit = null }) {
  const args = [RATCHET_BIN, 'jobs', 'run', id, '--trigger', trigger, '--repo', ctx.repo, '--state', ctx.paths.stateDir]
  if (commit) args.push('--commit', commit)
  const child = spawn(process.execPath, args, { cwd: ctx.repo, env: { ...ctx.env }, detached: true, stdio: 'ignore' })
  child.unref()
  return child.pid
}

// ---------------------------------------------------------------------------------------------------
// One run (the job's own process; no supervisor lock)

const BOOT_ID = (() => {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
  } catch {
    return ''
  }
})()

/**
 * The identity of a running process: its pid with its start time and this boot, which a reused pid (or
 * the same pid after a reboot) does not share. Null when it is gone; `{ pid, token: null }` where its
 * start time cannot be read.
 */
function processIdentity(pid) {
  const { alive, startToken } = processInfo(pid)
  if (!alive) return null
  return { pid, token: startToken === null ? null : `${BOOT_ID}/${startToken}` }
}

/** Whether `recorded` (`{ pid, token }`) still names the process it was taken from. */
function stillRunning(recorded) {
  if (!Number.isInteger(recorded?.pid) || recorded.pid < 1) return false
  const now = processIdentity(recorded.pid)
  return now !== null && (now.token === null || now.token === recorded.token)
}

const lockFile = (ctx, id) => join(ctx.paths.jobWork(id), 'run.lock')

function readOwner(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function writeJson(file, value) {
  writeFileSync(`${file}.tmp`, JSON.stringify(value))
  renameSync(`${file}.tmp`, file)
}

/** Whether a run of the job is going now (its lock is held by the process that took it). */
export function jobRunning(ctx, id) {
  return stillRunning(readOwner(lockFile(ctx, id)))
}

/**
 * The job's own lock: one run of a job at a time. Read, judged and taken under a mutex, so two runs that
 * find the same dead owner cannot both take it. Returns the release function, or null when held.
 */
function takeJobLock(file) {
  const me = { ...processIdentity(process.pid), at: new Date().toISOString() }
  const mutex = `${file}.mutex`
  const taken = withFileMutex(mutex, () => {
    if (stillRunning(readOwner(file))) return false
    writeJson(file, me)
    return true
  })
  if (!taken) return null
  return () => withFileMutex(mutex, () => {
    const owner = readOwner(file)
    if (owner?.pid === me.pid && owner?.token === me.token) rmSync(file, { force: true })
  })
}

/** The next run number: after every run on disk and every run the journal names. */
function nextRun(ctx, id) {
  const dir = ctx.paths.jobDir(id)
  let highest = 0
  for (const name of existsSync(dir) ? readdirSync(dir) : []) if (/^\d+$/.test(name)) highest = Math.max(highest, Number(name))
  for (const event of ctx.journal.read()) if (event.type === 'job.start' && event.id === id) highest = Math.max(highest, event.n)
  return highest + 1
}

function pruneRuns(ctx, id) {
  const dir = ctx.paths.jobDir(id)
  const runs = readdirSync(dir).filter((name) => /^\d+$/.test(name)).map(Number).sort((a, b) => a - b)
  for (const n of runs.slice(0, Math.max(0, runs.length - KEEP_RUNS))) rmSync(join(dir, String(n)), { recursive: true, force: true })
}

/** The 1-minute load average at the start, sampled during the run: `{ start, mean, max }`. */
function sampleLoad() {
  const samples = [loadavg()[0]]
  const timer = setInterval(() => samples.push(loadavg()[0]), LOAD_SAMPLE_MS)
  timer.unref()
  return () => {
    clearInterval(timer)
    samples.push(loadavg()[0])
    const round = (x) => Math.round(x * 100) / 100
    return { start: round(samples[0]), mean: round(samples.reduce((a, b) => a + b, 0) / samples.length), max: round(Math.max(...samples)) }
  }
}

/** CPU seconds this process's waited-for children used (Linux `/proc/self/stat`); null elsewhere. */
function childCpu() {
  try {
    const fields = readFileSync('/proc/self/stat', 'utf8').split(') ')[1].split(' ')
    return (Number(fields[13]) + Number(fields[14])) / 100
  } catch {
    return null
  }
}

/**
 * `argv` confined by bubblewrap: the whole file system read-only except `writable`; a private `/tmp`; a
 * private `/run` that keeps only the resolver's directory (so the user's session bus and agents and the
 * container daemon's socket are out of reach); and a process namespace of its own, in which it sees and
 * signals only its own processes, and which dies with its first process. The network is not confined.
 */
function confined(argv, writable) {
  return ['bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
    '--tmpfs', '/run', '--ro-bind-try', '/run/systemd/resolve', '/run/systemd/resolve', '--unshare-pid',
    ...writable.flatMap((dir) => ['--bind', dir, dir]), '--', ...argv]
}

let bwrap = null
/** Whether bubblewrap can confine a command here (with everything `confined` asks of it). */
export function confinementAvailable() {
  if (bwrap === null) {
    const [command, ...args] = confined(['true'], [])
    bwrap = spawnSync(command, args, { stdio: 'ignore', timeout: 10_000 }).status === 0
  }
  return bwrap
}

/** The namespace of the branches Ratchet itself moves (the integration branch is required to be in it). */
const RATCHET_REFS = 'refs/heads/ratchet/'

/**
 * What an unconfined job must leave as it found: the repository's files, HEAD and refs (but Ratchet's own
 * branches, which the cycle may move meanwhile), and the sealed state.
 */
function projectSnapshot(ctx) {
  const git = (args) => spawnSync('git', ['-C', ctx.repo, ...args], { encoding: 'utf8', env: { ...ctx.env, GIT_OPTIONAL_LOCKS: '0' } }).stdout ?? ''
  return {
    files: git(['status', '--porcelain=v1', '--untracked-files=all']),
    refs: git(['for-each-ref', '--format=%(refname) %(objectname)']).split('\n').filter((line) => !line.startsWith(RATCHET_REFS)).join('\n'),
    head: git(['rev-parse', 'HEAD']),
    sealed: ctx.integrity.verify({ restore: false }).ok,
  }
}

/**
 * The directories of one run. The runner's: `work` (the job's lock, a preview's `current.json`) and
 * `runDir` (`job.json`, the logs). The job's own, the only ones a confined command may write: its `home`
 * and `cache` (kept between runs), its run's `out` (`RATCHET_JOB_OUT`), and its checkout or build.
 */
function runDirs(ctx, id, n) {
  const work = ctx.paths.jobWork(id)
  const runDir = ctx.paths.jobRunDir(id, n)
  return { work, runDir, home: join(work, 'home'), cache: join(work, 'cache'), tmp: join(work, 'tmp'), outDir: join(runDir, 'out') }
}

function jobEnv(ctx, job, { n, commit, dirs, confine }) {
  for (const dir of [dirs.home, dirs.cache, dirs.outDir, ...(confine ? [] : [dirs.tmp])]) mkdirSync(dir, { recursive: true })
  const kind = contributed.get(job.kind)?.env?.(job, ctx) ?? {}
  return childEnv(ctx.env, ctx.config.env, job.env, kind, {
    RATCHET_JOB_ID: job.id, RATCHET_JOB_RUN: String(n), RATCHET_JOB_COMMIT: commit, RATCHET_JOB_OUT: dirs.outDir,
    HOME: dirs.home, XDG_CACHE_HOME: dirs.cache, TMPDIR: confine ? '/tmp' : dirs.tmp,
  })
}

/** What a confined command of the job may write: `cwd` (its checkout or build) and its own directories. */
const writableFor = (dirs, cwd) => [cwd, dirs.home, dirs.cache, dirs.outDir]

/** Run one command of a job in `cwd`, confined unless the job says otherwise. */
async function execute(ctx, job, { cmd, cwd, env, dirs, outputFile, timeoutSec, signal }) {
  const confine = job.confine !== false
  if (confine && !confinementAvailable()) {
    return { result: 'failed', reason: 'confine', detail: 'bubblewrap is not available to confine the job; set "confine": false to run it unconfined (it is then checked for writes outside its directories)' }
  }
  const before = confine ? null : projectSnapshot(ctx)
  const shell = ctx.config.shell
  const cpu = childCpu()
  const run = await runCommand({
    cmd, cwd, timeoutSec, shell, env, signal, outputFile,
    argv: confine ? confined([...shell, cmd], writableFor(dirs, cwd)) : null,
    killGraceSeconds: ctx.config.monitor.killGraceSeconds, maxOutputBytes: ctx.config.limits.maxOutputBytes, tailChars: 2000,
  })
  const cpuSec = cpu === null ? null : Math.round((childCpu() - cpu) * 100) / 100
  let result = run.state === 'pass' ? 'ok' : run.timedOut ? 'timeout' : 'failed'
  let reason = result === 'ok' ? null : run.timedOut ? 'timeout' : (run.reason ?? 'exit')
  if (before !== null) {
    const after = projectSnapshot(ctx)
    const moved = ['files', 'refs', 'head', 'sealed'].filter((key) => after[key] !== before[key])
    if (moved.length > 0) {
      result = 'trespass'
      reason = `changed outside its directories: ${moved.join(', ')}`
    }
  }
  return { result, reason, exit: run.exitCode ?? null, cpuSec, detail: run.detail ?? null }
}

async function runCommandJob(ctx, job, { n, commit, dirs, env, signal }) {
  const src = join(dirs.work, 'runs', String(n))
  rmSync(src, { recursive: true, force: true })
  await ctx.git.materialize({ commit, dir: src })
  try {
    return await execute(ctx, job, { cmd: job.cmd, cwd: src, env, dirs, outputFile: join(dirs.runDir, 'out.log'), timeoutSec: job.timeoutSec, signal })
  } finally {
    rmSync(src, { recursive: true, force: true })
  }
}

/**
 * Read a file the job's command left in its `RATCHET_JOB_OUT`, for a kind's `end`: never through a link,
 * never a FIFO or device, at most `maxBytes`. What it returns was written by the job: a record to keep,
 * never a decision (FLOW.md F9.1).
 * @param {string} outDir
 * @param {string} name a plain file name
 * @param {{ maxBytes?: number }} [options] default 1 MB
 * @returns {string | null} null when it is missing, not a regular file, or larger than `maxBytes`
 */
export function readJobOutput(outDir, name, { maxBytes = 1_000_000 } = {}) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(name)) return null
  let fd
  try {
    fd = openSync(join(outDir, name), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
  } catch {
    return null
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > maxBytes) return null
    const bytes = Buffer.alloc(stat.size)
    const read = stat.size === 0 ? 0 : readSync(fd, bytes, 0, stat.size, 0)
    return bytes.subarray(0, read).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

// ---------------------------------------------------------------------------------------------------
// Previews

const currentFile = (ctx, id) => join(ctx.paths.jobWork(id), 'current.json')
const forwarderFile = (ctx, id) => join(ctx.paths.jobWork(id), 'forward.json')

/** The instance a preview serves now (`{ port, pid, pgid, token, n, commit, build }`), or null. */
export function readCurrent(ctx, id) {
  return readOwner(currentFile(ctx, id))
}

const address = (job) => `http://127.0.0.1:${job.port}/`

/** An HTTP GET of `path` on a loopback port: whether it answered 2xx or 3xx within `timeoutMs`. */
function get(port, path, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', timeout: timeoutMs }, (res) => {
      res.resume()
      resolve(res.statusCode >= 200 && res.statusCode < 400)
    })
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(false))
    req.end()
  })
}

/** Whether a preview answers at its address now. */
export function answers(job) {
  return get(job.port, job.health)
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

const listening = (port) => new Promise((resolve) => {
  const socket = connect(port, '127.0.0.1')
  socket.on('connect', () => {
    socket.destroy()
    resolve(true)
  })
  socket.on('error', () => resolve(false))
})

/** Wait `ms`, or less when `signal` aborts. */
const sleep = (ms, signal = null) => new Promise((resolve) => {
  if (signal?.aborted) return resolve()
  const done = () => {
    clearTimeout(timer)
    signal?.removeEventListener('abort', done)
    resolve()
  }
  const timer = setTimeout(done, ms)
  signal?.addEventListener('abort', done, { once: true })
})

/**
 * Start a detached process in its own session, its output appended to `log` (opened by the runner, never
 * through a link). Returns its identity and group: `{ pid, pgid, token }`.
 */
function startDetached(argv, { cwd, env, log }) {
  const fd = openSync(log, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW, 0o600)
  try {
    const child = spawn(argv[0], argv.slice(1), { cwd, env, detached: true, stdio: ['ignore', fd, fd] })
    child.unref()
    return { pid: child.pid, pgid: child.pid, token: processIdentity(child.pid)?.token ?? null }
  } finally {
    closeSync(fd)
  }
}

/**
 * Stop a preview instance the runner started, by its recorded group: only while the group's first pid is
 * still that process, or gone (a pid that still leads members of its group is never handed out again).
 */
async function stopInstance(instance) {
  if (!Number.isInteger(instance?.pgid) || instance.pgid < 2) return
  const leader = processIdentity(instance.pgid)
  if (leader !== null && !stillRunning({ pid: instance.pgid, token: instance.token })) return
  if (groupAlive(instance.pgid)) await killGroup(instance.pgid, 2)
}

/** Remove one of the job's build directories (`<work>/builds/<n>`), and nothing else. */
function removeBuild(work, build) {
  if (typeof build !== 'string' || dirname(build) !== join(work, 'builds') || !/^\d+$/.test(basename(build))) return
  try {
    if (!lstatSync(build).isDirectory()) return
  } catch {
    return
  }
  rmSync(build, { recursive: true, force: true })
}

/** Keep the preview's forwarder on its port: start it when nothing listens there. */
async function ensureForwarder(ctx, job) {
  const work = ctx.paths.jobWork(job.id)
  if (stillRunning(readOwner(forwarderFile(ctx, job.id))) && await listening(job.port)) return { ok: true }
  if (await listening(job.port)) return { ok: false, reason: 'port', detail: `port ${job.port} is taken by another program` }
  const forwarder = startDetached([process.execPath, FORWARDER, String(job.port), currentFile(ctx, job.id)], { cwd: work, env: { PATH: process.env.PATH ?? '' }, log: join(work, 'forward.log') })
  writeJson(forwarderFile(ctx, job.id), { pid: forwarder.pid, token: forwarder.token })
  for (let waited = 0; waited < 5000; waited += 100) {
    if (await listening(job.port)) return { ok: true }
    await sleep(100)
  }
  return { ok: false, reason: 'port', detail: `the forwarder did not listen on port ${job.port}` }
}

async function waitHealthy(job, instance, port, signal) {
  const deadline = Date.now() + job.startSec * 1000
  while (Date.now() < deadline && !signal?.aborted) {
    if (!groupAlive(instance.pgid)) return { ok: false, reason: 'start', detail: 'the instance exited before it answered' }
    if (await get(port, job.health, 1000)) return { ok: true }
    await sleep(300, signal)
  }
  if (signal?.aborted) return { ok: false, reason: 'stopped', detail: 'the run was stopped before the instance answered' }
  return { ok: false, reason: 'health', detail: `no answer on ${job.health} within ${job.startSec} s` }
}

const PROC_NET = ['/proc/net/tcp', '/proc/net/tcp6']

/** Whether an address of `/proc/net/tcp*` (hex, as the kernel prints it) is a loopback address. */
function loopbackHex(hex) {
  if (hex.length === 8) return hex.slice(6) === '7F'
  return hex === '00000000000000000000000001000000' || (hex.startsWith('0000000000000000FFFF0000') && hex.slice(30) === '7F')
}

function readableHex(hex) {
  if (hex.length === 8) return hex.match(/../g).reverse().map((byte) => parseInt(byte, 16)).join('.')
  return /^0+$/.test(hex) ? '[::]' : `[${hex.toLowerCase()}]`
}

/**
 * The TCP addresses beyond loopback that a process group and every descendant of it listen on (Linux:
 * their socket descriptors, found in `/proc/net/tcp*`); null where `/proc` cannot tell.
 * @param {number} pgid
 * @returns {string[] | null} `address:port` each
 */
export function exposedListeners(pgid) {
  if (!PROC_NET.some((file) => existsSync(file))) return null
  const procs = []
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'latin1')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      procs.push({ pid: Number(name), ppid: Number(fields[1]), pgrp: Number(fields[2]) })
    } catch {}
  }
  const members = new Set(procs.filter((proc) => proc.pgrp === pgid).map((proc) => proc.pid))
  for (let grew = true; grew;) {
    grew = false
    for (const proc of procs) {
      if (!members.has(proc.pid) && members.has(proc.ppid)) {
        members.add(proc.pid)
        grew = true
      }
    }
  }
  const sockets = new Set()
  for (const pid of members) {
    let fds = []
    try {
      fds = readdirSync(`/proc/${pid}/fd`)
    } catch {
      continue
    }
    for (const fd of fds) {
      try {
        const match = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`))
        if (match) sockets.add(match[1])
      } catch {}
    }
  }
  const exposed = []
  for (const file of PROC_NET) {
    let lines = []
    try {
      lines = readFileSync(file, 'utf8').trim().split('\n').slice(1)
    } catch {
      continue
    }
    for (const line of lines) {
      const fields = line.trim().split(/\s+/)
      const [hex, port] = fields[1].split(':')
      if (fields[3] === '0A' && sockets.has(fields[9]) && !loopbackHex(hex)) exposed.push(`${readableHex(hex)}:${parseInt(port, 16)}`)
    }
  }
  return exposed
}

async function runPreview(ctx, job, { n, commit, trigger, dirs, env, signal }) {
  const { work, runDir } = dirs
  const current = readCurrent(ctx, job.id)
  const fields = (served, replaced) => ({ address: address(job), served, replaced })
  const failed = (outcome) => ({ result: 'failed', ...outcome, fields: fields(current?.commit ?? null, null) })
  const confine = job.confine !== false
  if (confine && !confinementAvailable()) return failed({ reason: 'confine', detail: 'bubblewrap is not available' })
  const fresh = trigger !== 'revive'
  let build
  if (!fresh) {
    if (current === null || dirname(current.build ?? '') !== join(work, 'builds') || !existsSync(current.build)) return { result: 'failed', reason: 'nothing to revive', fields: fields(null, null) }
    build = current.build
  } else {
    build = join(work, 'builds', String(n))
    rmSync(build, { recursive: true, force: true })
    await ctx.git.materialize({ commit, dir: build })
    if (job.cmd.trim() !== '') {
      const built = await execute(ctx, job, { cmd: job.cmd, cwd: build, env, dirs, outputFile: join(runDir, 'build.log'), timeoutSec: job.timeoutSec, signal })
      if (built.result !== 'ok') {
        removeBuild(work, build)
        return { ...built, reason: built.result === 'failed' ? 'build' : built.reason, fields: fields(current?.commit ?? null, null) }
      }
    }
  }
  const port = await freePort()
  const serveEnv = { ...env, PORT: String(port), HOST: '127.0.0.1' }
  const argv = confine ? confined([...ctx.config.shell, job.serve], writableFor(dirs, build)) : [...ctx.config.shell, job.serve]
  const instance = startDetached(argv, { cwd: build, env: serveEnv, log: join(runDir, 'serve.log') })
  const abandon = async (outcome) => {
    await stopInstance(instance)
    if (fresh) removeBuild(work, build)
    return failed(outcome)
  }
  const healthy = await waitHealthy(job, instance, port, signal)
  if (!healthy.ok) return abandon({ reason: healthy.reason, detail: healthy.detail })
  // F9.2: loopback only. The instance is told HOST=127.0.0.1; one that listens beyond loopback anyway is
  // stopped before the forwarder sends anything to it.
  const exposed = exposedListeners(instance.pgid)
  if (exposed !== null && exposed.length > 0) {
    return abandon({ reason: 'exposed', detail: `the instance listens beyond loopback (${exposed.join(', ')}); serve must bind 127.0.0.1 (HOST and PORT are set)` })
  }
  const forwarder = await ensureForwarder(ctx, job)
  if (!forwarder.ok) return abandon({ reason: forwarder.reason, detail: forwarder.detail })
  const served = fresh ? commit : current.commit
  writeJson(currentFile(ctx, job.id), { port, pid: instance.pid, pgid: instance.pgid, token: instance.token, n, commit: served, build })
  // The old instance finishes the connections it has, then stops; its build goes with it. A stopped run
  // cuts the wait short but still stops it.
  if (current !== null && current.pgid !== instance.pgid) {
    if (job.drainSec > 0) await sleep(job.drainSec * 1000, signal)
    await stopInstance(current)
    if (current.build !== build) removeBuild(work, current.build)
  }
  return { result: 'ok', fields: fields(served, fresh ? (current?.commit ?? null) : null) }
}

/**
 * Run one job now, in this process, outside the supervisor lock: the body of `ratchet jobs run`.
 * @param {object} ctx a context without the supervisor lock
 * @param {{ id: string, trigger?: string, commit?: string | null, signal?: AbortSignal | null }} run aborting
 *   `signal` stops the run: its command is killed and it ends `stopped`, still with `job.end`
 * @returns {Promise<object>} the `job.end` fields, or `{ skipped: reason }`
 * @throws {RatchetError} `E_USAGE_JOB` for a job that is not declared
 */
export async function runJob(ctx, { id, trigger = 'demand', commit = null, signal = null }) {
  const job = declaredJobs(ctx.config)[id]
  if (!job) throw new RatchetError('E_USAGE_JOB', `no job ${JSON.stringify(id)} is declared (config "jobs")`, { id })
  mkdirSync(ctx.paths.jobWork(id), { recursive: true })
  const release = takeJobLock(lockFile(ctx, id))
  if (release === null) {
    ctx.journal.append('job.skipped', { id, trigger, reason: 'running' })
    return { skipped: 'running' }
  }
  try {
    const target = commit ?? (trigger === 'revive' ? readCurrent(ctx, id)?.commit : null) ?? loadState(ctx).integration
    if (!target) {
      ctx.journal.append('job.skipped', { id, trigger, reason: 'no-integration' })
      return { skipped: 'no-integration' }
    }
    const n = nextRun(ctx, id)
    const dirs = runDirs(ctx, id, n)
    mkdirSync(dirs.runDir, { recursive: true })
    ctx.journal.append('job.start', { id, n, kind: job.kind, trigger, commit: target })
    const started = Date.now()
    const stopLoad = sampleLoad()
    const confine = job.confine !== false
    const env = jobEnv(ctx, job, { n, commit: target, dirs, confine })
    let outcome
    let releaseLease = () => {}
    const cpu = childCpu()
    try {
      const lease = job.lease ? jobLease(ctx.config, job.lease, ctx.env) : null
      if (job.lease && lease === null) {
        outcome = { result: 'failed', reason: 'lease', detail: `job ${id} takes the ${job.lease} lease, and no lease root is set: set execution.leaseRoot (or XDG_CACHE_HOME)` }
      } else {
        // RR-13: a preview holds its lease while it builds, starts and drains; the jobs behind it wait that long.
        const holdSec = job.timeoutSec + (job.kind === 'preview' ? job.startSec + job.drainSec : 0)
        if (lease !== null) releaseLease = await acquireResourceLease(lease, { signal, timeoutSec: job.timeoutSec, holdSec })
        outcome = job.kind === 'preview'
          ? await runPreview(ctx, job, { n, commit: target, trigger, dirs, env, signal })
          : await runCommandJob(ctx, job, { n, commit: target, dirs, env, signal })
      }
    } catch (error) {
      outcome = { result: 'failed', reason: 'error', detail: error.message }
    } finally {
      releaseLease()
    }
    if (signal?.aborted && outcome.result !== 'ok') outcome = { ...outcome, result: 'stopped', reason: 'stopped' }
    const load = stopLoad()
    let extra = {}
    try {
      extra = contributed.get(job.kind)?.end?.({ job, n, runDir: dirs.runDir, outDir: dirs.outDir, commit: target, outcome }) ?? {}
    } catch (error) {
      extra = { endError: error.message }
    }
    const cpuSec = outcome.cpuSec ?? (cpu === null ? null : Math.round((childCpu() - cpu) * 100) / 100)
    const end = {
      id, n, kind: job.kind, trigger, commit: target, result: outcome.result, reason: outcome.reason ?? null, exit: outcome.exit ?? null,
      ms: Date.now() - started, load, cpuSec, ...(outcome.fields ?? {}), ...extra,
    }
    writeFileSync(join(dirs.runDir, 'job.json'), `${JSON.stringify({ ...end, at: new Date(started).toISOString(), detail: outcome.detail ?? null }, null, 2)}\n`, { flag: 'wx' })
    ctx.journal.append('job.end', end)
    pruneRuns(ctx, id)
    return end
  } finally {
    release()
  }
}

// ---------------------------------------------------------------------------------------------------
// Acting on results (the cycle) and reading

/**
 * The `job.end` events of a kind that the cycle has not acted on yet, oldest first.
 * @param {object} ctx
 * @param {string} kind
 * @param {{ state?: object, events?: object[] }} [options]
 * @returns {object[]}
 */
export function unconsumedJobEnds(ctx, kind, { state = loadState(ctx), events = ctx.journal.read() } = {}) {
  const consumed = state.jobs?.consumed ?? {}
  return events.filter((event) => event.type === 'job.end' && event.kind === kind && event.n > (consumed[event.id] ?? 0))
}

/**
 * Record that the cycle has acted on run `n` of job `id` (and every earlier run of it).
 * @param {object} ctx a context holding the supervisor lock
 * @param {string} id
 * @param {number} n
 * @param {object | null} [state] the cycle's copy of the state, kept in step
 */
export function markJobConsumed(ctx, id, n, state = null) {
  changeJobs(ctx, state, (jobsState) => {
    jobsState.consumed ??= {}
    jobsState.consumed[id] = Math.max(jobsState.consumed[id] ?? 0, n)
  })
}

/**
 * `ratchet jobs --json`: every declared job, its last run, whether one is going, and when it is next due.
 * @param {object} ctx
 * @returns {Promise<{ version: 1, jobs: object[] }>}
 */
export async function jobsView(ctx, { state = loadState(ctx), events = ctx.journal.read() } = {}) {
  const now = ctx.clock.now().getTime()
  const accepted = loadTasks(ctx).filter((task) => task.accepted).length
  const jobs = []
  for (const job of Object.values(declaredJobs(ctx.config))) {
    const lastEnd = events.filter((event) => event.type === 'job.end' && event.id === job.id).at(-1) ?? null
    const launched = state.jobs?.launched?.[job.id] ?? null
    const every = job.on.find((on) => on?.every)
    const view = {
      id: job.id, kind: job.kind, on: job.on, lease: job.lease,
      running: jobRunning(ctx, job.id),
      last: lastEnd && { n: lastEnd.n, result: lastEnd.result, reason: lastEnd.reason, commit: lastEnd.commit, at: lastEnd.ts, ms: lastEnd.ms },
      due: dueTrigger(job, launched, { integration: state.integration, now, accepted }),
      nextAt: every && launched ? new Date(Date.parse(launched.at) + everyMs(every.every)).toISOString() : null,
    }
    if (job.kind === 'preview') {
      view.address = address(job)
      view.served = readCurrent(ctx, job.id)?.commit ?? null
      view.answers = await answers(job)
    }
    jobs.push(view)
  }
  return { version: 1, jobs }
}
