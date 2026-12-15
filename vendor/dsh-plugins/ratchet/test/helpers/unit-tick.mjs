/**
 * End-to-end projects for the tests of the attempt and the tick: a real temporary repository made with
 * the kit (`kit.makeRepo`), scripted fake agents (`kit.agent`), and what `ratchet init` and
 * `ratchet goal approve` leave behind, set up through the modules because the CLI is built later.
 *
 * Ticks run in this process (`project.tick()`), or in a child process when a test must kill the
 * supervisor (`await project.childTick(env)`). Assertions read the state directory like the scenario tests do:
 * `project.task(id)`, `project.journal()`, `project.escalations()`, `project.rev(ref)`.
 */
import { spawn } from 'node:child_process'
import fs, { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { initConfig } from '../../src/config.mjs'
import { createContext } from '../../src/context.mjs'
import { submitTasks } from '../../src/contract.mjs'
import { sha256File } from '../../src/fsx.mjs'
import { integrationRef } from '../../src/ledger.mjs'
import { acquireLock } from '../../src/lock.mjs'
import { jobRunning } from '../../src/jobs.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import { runTick } from '../../src/tick.mjs'
import { DEFAULT_GOAL, FAST, agent, counter, makeRepo, notes, personEnv, prompts, waitFor } from './kit.mjs'

export { cleanup } from './kit.mjs'

/**
 * A tick schedules jobs in detached processes. Their lock is released after the final
 * journal write and pruning, so observing the tick exit alone cannot make teardown safe.
 * @param {object} project isolated project from startProject
 * @param {string} id job ID
 * @returns {Promise<object>} the scheduled job's terminal event
 */
export function waitForScheduledJob(project, id) {
  return waitFor(() => {
    const end = project.events('job.end').findLast((event) => event.id === id && event.trigger === 'schedule')
    return end && !jobRunning(project.ctx, id) ? end : null
  }, { timeoutMs: 30_000 })
}

// Every sealed write and every journal append is flushed to the drive (fsync), which on macOS is a full
// flush that serializes across processes: with it, the dozens of supervisor cycles these test files run
// take several times as long, and most of that is waiting for the drive. What a flush buys (the state
// surviving a power loss) is not what these files test, and fsx, integrity and journal have their own
// tests, which flush for real. So the flush is skipped in this process; nothing a test can observe
// changes. Supervisors started as child processes (`childTick`, `startChildTick`) flush as in
// production. Set RATCHET_TEST_FSYNC=1 to keep the flushes here too.
if (process.env.RATCHET_TEST_FSYNC !== '1') {
  fs.fsyncSync = () => {}
  syncBuiltinESMExports()
}

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = resolve(HERE, '../../src')

/** The environment a supervisor is given in these tests: a person's (`personEnv`), without git and ratchet variables. */
export function cleanEnv(extra = {}) {
  const env = personEnv()
  for (const name of Object.keys(env)) {
    if (name.startsWith('GIT_') || (name.startsWith('RATCHET_') && name !== 'RATCHET_UNIT_PREFIX')) delete env[name]
  }
  return { ...env, ...extra }
}

function merge(base, extra) {
  if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) return extra
  const out = base !== null && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {}
  for (const [key, value] of Object.entries(extra)) out[key] = merge(out[key], value)
  return out
}

/** A file that is wrong on the main branch, and the check that says so. */
export const FILES = { 'src/fix.txt': 'broken\n', 'test/keep.txt': 'kept\n' }
export const CHECK = 'grep -qx fixed src/fix.txt'
/** The body of a fake worker that does the task. */
export const FIX = "write('src/fix.txt', 'fixed\\n')"

/** The script a child supervisor runs: open the project, run one tick, exit with its code. */
const CHILD = `
import { openProject } from ${JSON.stringify(pathToFileURL(join(SRC, 'context.mjs')).href)}
import { runTick } from ${JSON.stringify(pathToFileURL(join(SRC, 'tick.mjs')).href)}
const ctx = await openProject({ repo: process.argv[1] })
process.exitCode = await runTick(ctx)
`

/**
 * Make an initialised project.
 *
 * @param {object} [options]
 * @param {Record<string, string>} [options.files] the files of the first commit on `main`
 * @param {Record<string, string | ((repo: object) => object)>} [options.agents] runner name to the body
 *   of a fake agent (see `kit.agent`) or to a function returning a runner definition. Unless
 *   `config.roles.worker` says otherwise, every agent that `config.roles` does not give another role is
 *   a worker tier, in order
 * @param {object | ((repo: object) => object)} [options.config] merged over `ratchet init`'s
 *   configuration, the kit's fast timings, `project.protected: ["test/**"]` and a work root outside the
 *   repository
 * @param {string} [options.goal] the content of GOAL.md
 * @param {Record<string, string>} [options.env] extra environment of the supervisor (for example
 *   `RATCHET_TEST` and `RATCHET_FAULT`)
 * @returns {Promise<object>} the kit's repository object plus `ctx`, `logs`, `tick`, `childTick`,
 *   `startChildTick`, `addTask`, `prompts`, `notes`, `counter`, `events`, `holdLock`
 */
export async function startProject({ files = FILES, agents = {}, config = {}, goal = DEFAULT_GOAL, env = {} } = {}) {
  const repo = makeRepo({ files })
  const extra = typeof config === 'function' ? config(repo) : config
  const runners = {}
  for (const [name, def] of Object.entries(agents)) runners[name] = typeof def === 'string' ? agent(repo, name, def) : def(repo)
  const otherRoles = ['planner', 'verifier', 'auditor'].map((role) => extra.roles?.[role]).filter(Boolean)
  const base = {
    worktreeRoot: join(repo.aux, 'work root'),
    project: { protected: ['test/**'] },
    roles: { worker: Object.keys(runners).filter((name) => !otherRoles.includes(name)) },
    runners,
  }
  const logs = []
  const ctx = createContext({
    repo: repo.dir,
    stateDir: join(repo.dir, '.ratchet'),
    config: merge(merge(merge(initConfig({ mainBranch: repo.main, authorization: 'human' }), FAST), base), extra),
    env: cleanEnv(env),
    log: (level, message) => logs.push(`${level}: ${message}`),
  })

  // What `ratchet init` and `ratchet goal approve` do.
  mkdirSync(join(repo.dir, '.git', 'info'), { recursive: true })
  appendFileSync(join(repo.dir, '.git', 'info', 'exclude'), '.ratchet/\n')
  ctx.integrity.writeJson(ctx.paths.config(), ctx.config)
  mkdirSync(ctx.stateDir, { recursive: true })
  writeFileSync(ctx.paths.goal(), goal)
  ctx.integrity.writeJson(ctx.paths.goalLock(), { sha256: sha256File(ctx.paths.goal()), approvedAt: ctx.clock.iso() })
  const head = repo.rev('HEAD')
  await ctx.git.updateRef(integrationRef(ctx.config), head, null)
  saveState(ctx, { ...loadState(ctx), integration: head })

  const childEnv = (more = {}) => cleanEnv({ ...env, ...more })
  return Object.assign(repo, {
    ctx,
    logs,
    head,
    /** Run one tick in this process; returns the exit code. */
    tick: (options = {}) => runTick(ctx, { handleSignals: false, ...options }),
    /** Start a tick in a child process without waiting; returns `{ child, done }`, `done` resolving to `{ code, signal, stderr }`. */
    startChildTick(more = {}) {
      const child = spawn(process.execPath, ['--input-type=module', '-e', CHILD, repo.dir], { env: childEnv(more), stdio: ['ignore', 'ignore', 'pipe'] })
      let stderr = ''
      child.stderr.on('data', (chunk) => { stderr += chunk })
      const done = new Promise((res) => child.on('close', (code, signal) => res({ code, signal, stderr })))
      return { child, done }
    },
    /** Run one tick in a child process to its end (without blocking this process); resolves to `{ code, signal, stderr }`. */
    childTick(more = {}) {
      const { child, done } = repo.startChildTick(more)
      const timer = setTimeout(() => child.kill('SIGKILL'), 120_000)
      return done.finally(() => clearTimeout(timer))
    },
    /**
     * Add a human task through the contract gate; it must be admitted and ready.
     * @returns {Promise<object>} the stored record
     */
    async addTask(input = {}) {
      const id = input.id ?? 'fix'
      const [result] = await submitTasks(ctx, [{ id, title: `fix ${id}`, goal: `make the check of ${id} pass`, check: { cmd: CHECK, timeoutSec: 30 }, ...input }], { origin: 'human' })
      if (!result.admitted || result.status !== 'ready') throw new Error(`task ${id} was not admitted: ${result.result} ${result.detail}`)
      return repo.task(id)
    },
    prompts: (name) => prompts(repo, name),
    notes: (name, key) => notes(repo, name, key),
    counter: (name, key) => counter(repo, name, key),
    /** Journal events of one type, optionally of one task. */
    events: (type, taskId) => repo.journal().filter((event) => event.type === type && (taskId === undefined || event.taskId === taskId)),
    openEscalations: (kind) => repo.escalations().filter((entry) => entry.status === 'open' && (kind === undefined || entry.kind === kind)),
    hasLock: () => existsSync(repo.state('lock')),
    /** Take the supervisor lock with a second context of the same project, as another supervisor would. */
    async holdLock({ mode = 'tick' } = {}) {
      const other = createContext({ repo: repo.dir, stateDir: join(repo.dir, '.ratchet'), config: ctx.config, env: cleanEnv(env), log: () => {} })
      const got = await acquireLock(other, { mode })
      if (!got.acquired) throw new Error('the lock could not be taken')
      return other
    },
  })
}
