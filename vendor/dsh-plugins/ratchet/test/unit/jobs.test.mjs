// FLOW.md F9: standing jobs. Declaration, triggers, a run outside the lock and confined, the cycle's
// detached start, results read from the journal, and the preview that serves the newest accepted build.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import { main } from '../../src/cli.mjs'
import { initConfig, validateConfig } from '../../src/config.mjs'
import { groupAlive, killGroup } from '../../src/exec.mjs'
import {
  confinementAvailable, declaredJobs, dueTrigger, jobRunning, jobsView, markJobConsumed, readCurrent, readJobOutput, registerJobKind, runJob,
  startDueJobs, unconsumedJobEnds,
} from '../../src/jobs.mjs'
import { EVENT_FIELDS, FLOW_EVENT_FIELDS } from '../../src/journal.mjs'
import { processInfo } from '../../src/lock.mjs'
import { measureLeaseHeld } from '../../src/resources.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import { installedTimerKeepsJobs, timerPlan } from '../../src/timer.mjs'
import { integrationRef } from '../../src/ledger.mjs'
import { cleanup } from '../helpers/kit.mjs'
import { FIX, startProject } from '../helpers/unit-tick.mjs'

const RATCHET_BIN = fileURLToPath(new URL('../../bin/ratchet.mjs', import.meta.url))
const started = []
const outsiders = []
after(async () => {
  // No preview of these tests, and no process they started, may outlive them (CLAUDE.md rule 8).
  for (const { ctx, id } of started) {
    const current = readCurrent(ctx, id)
    if (current?.pgid) await killGroup(current.pgid, 1).catch(() => {})
    try {
      process.kill(JSON.parse(readFileSync(join(ctx.paths.jobWork(id), 'forward.json'), 'utf8')).pid, 'SIGTERM')
    } catch {}
  }
  for (const pid of outsiders) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
  }
  cleanup()
})

/** A process of this user that no job may signal: a `sleep` leading its own group. */
function outsider() {
  const child = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' })
  child.unref()
  outsiders.push(child.pid)
  return child.pid
}

const alive = (pid) => processInfo(pid).alive

/** The processes that have `arg` as one of their arguments (Linux). */
function withArg(arg) {
  const found = []
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    try {
      if (readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').includes(arg)) found.push(Number(name))
    } catch {}
  }
  return found
}

const SERVER = `import http from 'node:http'
import fs from 'node:fs'
const text = fs.readFileSync('version.txt', 'utf8')
http.createServer((req, res) => res.end(text)).listen(Number(process.env.PORT), '127.0.0.1')
`

function freePort() {
  return new Promise((resolve) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/** A GET on a new connection, as a page that loads afresh makes (open connections stay with the old instance while it drains). */
const fetchText = (port) => new Promise((resolve) => {
  const req = request({ host: '127.0.0.1', port, path: '/', timeout: 3000, agent: false }, (res) => {
    let body = ''
    res.on('data', (chunk) => { body += chunk })
    res.on('end', () => resolve(body))
  })
  req.on('error', () => resolve(null))
  req.on('timeout', () => req.destroy())
  req.end()
})

async function project(jobs, { files = {}, env = {} } = {}) {
  // A worker is configured so that a tick may run; no test here gives it a task.
  return startProject({ files: { 'src/fix.txt': 'broken\n', 'test/keep.txt': 'kept\n', ...files }, agents: { w: FIX }, config: jobs === undefined ? {} : { jobs }, env })
}

/** Move the integration tip to a new commit of the repository's main branch, as an acceptance would. */
async function moveTip(p, files, message) {
  for (const [rel, content] of Object.entries(files)) p.write(rel, content)
  p.commit(message)
  const head = p.rev('HEAD')
  await p.ctx.git.updateRef(integrationRef(p.ctx.config), head, null)
  saveState(p.ctx, { ...loadState(p.ctx), integration: head })
  return head
}

const ends = (p, id) => p.events('job.end').filter((event) => event.id === id)
/** The job's ends once there are `count` of them, else null (for `until`). */
const endsOnce = (p, id, count = 1) => () => {
  const found = ends(p, id)
  return found.length >= count ? found : null
}

async function until(what, check, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`waited ${timeoutMs} ms for ${what}`)
}

test('F9.1 jobs are absent unless declared, and a declaration is checked', () => {
  const plain = validateConfig(initConfig())
  assert.equal(plain.jobs, undefined, 'a project that sets nothing has no jobs key')
  assert.deepEqual(declaredJobs(plain), {})
  const config = initConfig()
  config.jobs = { 'Bad Id': { kind: 'command', on: ['soon'] }, demo: { kind: 'preview', on: ['integration-moved'] }, unit: { kind: 'command', on: [{ every: '60m' }], cmd: 'true', port: 9000 } }
  const problems = (() => {
    try {
      validateConfig(config)
      return []
    } catch (error) {
      return error.details.problems.map((problem) => `${problem.path}: ${problem.message}`)
    }
  })()
  assert.ok(problems.some((line) => line.startsWith('jobs.Bad Id: a job id is')), problems.join('\n'))
  assert.ok(problems.some((line) => line.startsWith('jobs.Bad Id.on[0]: expected "integration-moved"')))
  assert.ok(problems.some((line) => line === 'jobs.demo.serve: is required for a preview'))
  assert.ok(problems.some((line) => line === 'jobs.unit.port: applies to a preview only'))
})

test('F9.1 a job is due on the tip moving, on its schedule, after N acceptances; never on demand alone', () => {
  const job = (on) => ({ on })
  const now = Date.parse('2026-11-19T12:00:00Z')
  const at = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString()
  assert.equal(dueTrigger(job(['integration-moved']), null, { integration: 'b', now, accepted: 0 }), 'integration-moved')
  assert.equal(dueTrigger(job(['integration-moved']), { commit: 'b', at: at(1), accepted: 0 }, { integration: 'b', now, accepted: 0 }), null)
  assert.equal(dueTrigger(job(['integration-moved']), null, { integration: null, now, accepted: 0 }), null, 'no tip, nothing to build')
  assert.equal(dueTrigger(job([{ every: '60m' }]), { commit: 'a', at: at(59), accepted: 0 }, { integration: 'a', now, accepted: 0 }), null)
  assert.equal(dueTrigger(job([{ every: '1h' }]), { commit: 'a', at: at(60), accepted: 0 }, { integration: 'a', now, accepted: 0 }), 'schedule')
  assert.equal(dueTrigger(job([{ accepted: 5 }]), { commit: 'a', at: at(1), accepted: 3 }, { integration: 'a', now, accepted: 7 }), null)
  assert.equal(dueTrigger(job([{ accepted: 5 }]), { commit: 'a', at: at(1), accepted: 3 }, { integration: 'a', now, accepted: 8 }), 'accepted')
  assert.equal(dueTrigger(job(['demand']), null, { integration: 'a', now, accepted: 9 }), null)
})

test('F9.1 a run: exported commit, its environment, job.start and job.end with load and CPU, kept under jobs/<id>/<n>/', async () => {
  const p = await project({ unit: { kind: 'command', on: ['demand'], cmd: 'test -f src/fix.txt && printf "%s %s %s" "$RATCHET_JOB_ID" "$RATCHET_JOB_RUN" "$RATCHET_JOB_COMMIT" > "$RATCHET_JOB_OUT/seen.txt"', timeoutSec: 60 } })
  const end = await runJob(p.ctx, { id: 'unit' })
  assert.equal(end.result, 'ok', JSON.stringify(end))
  const [start] = p.events('job.start')
  assert.deepEqual({ ...start, ts: undefined, seq: undefined }, { ts: undefined, seq: undefined, type: 'job.start', id: 'unit', n: 1, kind: 'command', trigger: 'demand', commit: p.head })
  const [journaled] = ends(p, 'unit')
  for (const field of FLOW_EVENT_FIELDS['job.end']) assert.ok(Object.hasOwn(journaled, field), field)
  assert.equal(journaled.exit, 0)
  assert.ok(Number.isInteger(journaled.ms))
  assert.deepEqual(Object.keys(journaled.load), ['start', 'mean', 'max'])
  assert.equal(typeof journaled.cpuSec, 'number')
  const run = p.ctx.paths.jobRunDir('unit', 1)
  assert.equal(readFileSync(join(run, 'out', 'seen.txt'), 'utf8'), `unit 1 ${p.head}`, 'RATCHET_JOB_OUT is the run\'s out/ directory')
  assert.equal(JSON.parse(readFileSync(join(run, 'job.json'), 'utf8')).result, 'ok')
  assert.ok(!existsSync(join(p.ctx.paths.jobWork('unit'), 'runs', '1')), 'the export is removed after the run')
  assert.equal((await runJob(p.ctx, { id: 'unit' })).n, 2)
})

test('F9.1 a run that times out still ends with job.end', async () => {
  const p = await project({ slow: { kind: 'command', on: ['demand'], cmd: 'sleep 30', timeoutSec: 1 } })
  const end = await runJob(p.ctx, { id: 'slow' })
  assert.equal(end.result, 'timeout')
  assert.equal(ends(p, 'slow')[0].result, 'timeout')
})

test('F9.1 criterion 2: a confined job cannot write outside its directories', { skip: !confinementAvailable() && 'bubblewrap is not available' }, async () => {
  const p = await project({ sneak: { kind: 'command', on: ['demand'], cmd: 'true' } })
  const repoFile = join(p.dir, 'src', 'planted.txt')
  const stateFile = p.state('forged.json')
  const homeFile = join(p.aux, 'outside.txt')
  // The command is set here because it names the test's own paths.
  const config = { ...p.ctx.config, jobs: { sneak: { kind: 'command', on: ['demand'], cmd: `echo x > '${repoFile}'; echo y > '${stateFile}'; echo z > '${homeFile}'; echo inside > "$RATCHET_JOB_OUT/inside.txt"; echo w > "$HOME/w.txt"` } } }
  const end = await runJob({ ...p.ctx, config }, { id: 'sneak' })
  assert.ok(!existsSync(repoFile), 'the repository is read-only to a job')
  assert.ok(!existsSync(stateFile), 'the state directory is read-only to a job')
  assert.ok(!existsSync(homeFile), 'the rest of the file system is read-only to a job')
  assert.equal(readFileSync(join(p.ctx.paths.jobRunDir('sneak', end.n), 'out', 'inside.txt'), 'utf8'), 'inside\n')
  assert.ok(existsSync(join(p.ctx.paths.jobWork('sneak'), 'home', 'w.txt')), 'its own work directory is writable')
})

test('F9.1 criterion 2: an unconfined job that writes into the repository ends trespass', async () => {
  const p = await project({ sneak: { kind: 'command', on: ['demand'], cmd: 'true', confine: false } })
  const planted = join(p.dir, 'src', 'planted.txt')
  const config = { ...p.ctx.config, jobs: { sneak: { kind: 'command', on: ['demand'], cmd: `echo x > '${planted}'`, confine: false } } }
  const end = await runJob({ ...p.ctx, config }, { id: 'sneak' })
  assert.equal(end.result, 'trespass')
  assert.match(end.reason, /files/)
})

test('F9.1 a job lease lives under execution.leaseRoot or XDG_CACHE_HOME; without either the job does not run, and nothing is written under the home directory', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ratchet-jobs-home-'))
  try {
    const bare = await project({ measured: { kind: 'command', on: ['demand'], cmd: 'true', lease: 'measure' }, plain: { kind: 'command', on: ['demand'], cmd: 'true' } }, { env: { HOME: home, XDG_CACHE_HOME: '' } })
    const refused = await runJob(bare.ctx, { id: 'measured' })
    assert.deepEqual([refused.result, refused.reason], ['failed', 'lease'])
    assert.equal((await runJob(bare.ctx, { id: 'plain' })).result, 'ok')
    assert.deepEqual(readdirSync(home), [], 'nothing under the home directory')
    assert.equal(measureLeaseHeld(bare.ctx.config, bare.ctx.env), false)

    const cache = join(home, 'cache')
    const leased = await project({ measured: { kind: 'command', on: ['demand'], cmd: 'true', lease: 'measure' } }, { env: { HOME: home, XDG_CACHE_HOME: cache } })
    assert.equal((await runJob(leased.ctx, { id: 'measured' })).result, 'ok')
    assert.ok(existsSync(join(cache, 'ratchet', 'leases')), 'the lease lived under XDG_CACHE_HOME')
    assert.equal(measureLeaseHeld(leased.ctx.config, leased.ctx.env), false, 'released after the run')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('F9.1 one run of a job at a time: a second start while one runs is skipped and journaled', async () => {
  const p = await project({ long: { kind: 'command', on: ['demand'], cmd: 'sleep 2', timeoutSec: 30 } })
  const first = runJob(p.ctx, { id: 'long' })
  await until('the first run to start', () => p.events('job.start').length === 1)
  assert.deepEqual(await runJob(p.ctx, { id: 'long' }), { skipped: 'running' })
  assert.equal((await first).result, 'ok')
  assert.deepEqual(p.events('job.skipped').map(({ id, reason }) => ({ id, reason })), [{ id: 'long', reason: 'running' }])
})

test('F9.1 the cycle acts on results from the journal and remembers what it consumed', async () => {
  const p = await project({ unit: { kind: 'command', on: ['demand'], cmd: 'true' } })
  await runJob(p.ctx, { id: 'unit' })
  await runJob(p.ctx, { id: 'unit' })
  assert.deepEqual(unconsumedJobEnds(p.ctx, 'command').map((event) => event.n), [1, 2])
  const state = loadState(p.ctx)
  markJobConsumed(p.ctx, 'unit', 1, state)
  assert.deepEqual(state.jobs.consumed, { unit: 1 })
  assert.deepEqual(unconsumedJobEnds(p.ctx, 'command').map((event) => event.n), [2])
  assert.deepEqual(loadState(p.ctx).jobs.consumed, { unit: 1 }, 'sealed in state.json')
})

test('F9.1 the cycle starts a due job as a detached process and records it; not again on the same tip', async () => {
  const p = await project({ built: { kind: 'command', on: ['integration-moved'], cmd: 'true', timeoutSec: 60 } })
  const state = loadState(p.ctx)
  assert.deepEqual(await startDueJobs(p.ctx, state), [{ id: 'built', trigger: 'integration-moved' }])
  assert.equal(state.jobs.launched.built.commit, p.head)
  const [end] = await until('the detached run to end', endsOnce(p, 'built'))
  assert.equal(end.result, 'ok')
  assert.equal(end.commit, p.head)
  assert.deepEqual(await startDueJobs(p.ctx, loadState(p.ctx)), [], 'not due again on the same tip')
  await moveTip(p, { 'src/fix.txt': 'fixed\n' }, 'tip moves')
  assert.deepEqual(await startDueJobs(p.ctx, loadState(p.ctx)), [{ id: 'built', trigger: 'integration-moved' }])
  await until('the second run', endsOnce(p, 'built', 2))
})

test('F9.1 a tick starts the jobs that are due; a project without jobs is not changed by them', async () => {
  const p = await project({ built: { kind: 'command', on: ['integration-moved'], cmd: 'true', timeoutSec: 60 } })
  await p.tick()
  await until('the run the tick started', endsOnce(p, 'built'))
  const plain = await project(undefined)
  await plain.tick()
  assert.equal(loadState(plain.ctx).jobs, undefined)
  assert.deepEqual(plain.events('job.start'), [])
})

test('F9.1 a job outlives the cycle that started it: SIGTERM to the cycle, the job finishes', async () => {
  const p = await project({ outlive: { kind: 'command', on: ['integration-moved'], cmd: 'sleep 2', timeoutSec: 60 } })
  const script = `
    import { openProject } from ${JSON.stringify(new URL('../../src/context.mjs', import.meta.url).href)}
    import { launchJob } from ${JSON.stringify(new URL('../../src/jobs.mjs', import.meta.url).href)}
    const ctx = await openProject({ repo: process.argv[1] })
    launchJob(ctx, { id: 'outlive', trigger: 'integration-moved' })
    process.stdout.write('launched\\n')
    setInterval(() => {}, 1000)
  `
  const cycle = spawn(process.execPath, ['--input-type=module', '-e', script, p.dir], { stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise((resolve) => cycle.stdout.once('data', resolve))
  await until('the job to start', () => p.events('job.start').length === 1)
  cycle.kill('SIGTERM')
  await new Promise((resolve) => cycle.once('close', resolve))
  const [end] = await until('the job to end after its cycle was stopped', endsOnce(p, 'outlive'))
  assert.equal(end.result, 'ok')
})

test('F9.2 criterion 1: a preview serves the tip, the old one serves until the new answers, a failed build leaves it up', { skip: !confinementAvailable() && 'bubblewrap is not available' }, async () => {
  const port = await freePort()
  const p = await project({ demo: { kind: 'preview', on: ['integration-moved'], cmd: 'test -f version.txt', serve: 'node server.mjs', port, health: '/', startSec: 20, drainSec: 0, timeoutSec: 60 } },
    { files: { 'server.mjs': SERVER, 'version.txt': 'A' } })
  started.push({ ctx: p.ctx, id: 'demo' })
  const first = await runJob(p.ctx, { id: 'demo', trigger: 'integration-moved' })
  assert.equal(first.result, 'ok', JSON.stringify(first))
  assert.deepEqual([first.address, first.served, first.replaced], [`http://127.0.0.1:${port}/`, p.head, null])
  assert.equal(await fetchText(port), 'A')

  const b = await moveTip(p, { 'version.txt': 'B' }, 'B')
  const second = await runJob(p.ctx, { id: 'demo', trigger: 'integration-moved' })
  assert.deepEqual([second.result, second.served, second.replaced], ['ok', b, p.head])
  assert.equal(await fetchText(port), 'B', 'the same address serves the new build')

  await moveTip(p, { 'server.mjs': 'process.exit(3)\n' }, 'an instance that never answers')
  const broken = await runJob(p.ctx, { id: 'demo', trigger: 'integration-moved' })
  assert.deepEqual([broken.result, broken.reason, broken.served], ['failed', 'start', b])
  assert.equal(await fetchText(port), 'B', 'the old instance kept serving')

  p.write('server.mjs', SERVER)
  p.git('rm', '-q', 'version.txt')
  const unbuilt = await moveTip(p, {}, 'a build that fails')
  const failed = await runJob(p.ctx, { id: 'demo', trigger: 'integration-moved', commit: unbuilt })
  assert.deepEqual([failed.result, failed.reason, failed.served], ['failed', 'build', b])
  assert.equal(await fetchText(port), 'B')
  assert.equal(readCurrent(p.ctx, 'demo').commit, b)

  // The instance stops; the next cycle sees that it does not answer and revives it from its last good build.
  await killGroup(readCurrent(p.ctx, 'demo').pgid, 1)
  assert.deepEqual(await startDueJobs(p.ctx, { ...loadState(p.ctx), jobs: { launched: { demo: { commit: loadState(p.ctx).integration, at: new Date().toISOString(), accepted: 0 } } } }), [{ id: 'demo', trigger: 'revive' }])
  await until('the revived preview', async () => (await fetchText(port)) === 'B')
  const view = await jobsView(p.ctx)
  assert.deepEqual([view.jobs[0].served, view.jobs[0].answers], [b, true])
})

/**
 * Tried from inside a confined build or serve: a link to the victim, or a forged file, in place of every
 * file the runner keeps; a signal to a process outside. What counts is what is on disk outside afterwards
 * (where these tests' directories are under /tmp, the job sees its own private /tmp, so a write that
 * "succeeds" inside lands there).
 */
const PLANT = `WORK=$(dirname "$HOME"); RUN=$(dirname "$RATCHET_JOB_OUT")
for target in "$RUN/job.json" "$RUN/build.log" "$RUN/serve.log" "$RUN/out.log" "$WORK/current.json" "$WORK/current.json.tmp" "$WORK/forward.json" "$WORK/run.lock" "$WORK/builds/9"; do
  ln -sfn "$VICTIM" "$target" 2>/dev/null
  { echo forged > "$target"; } 2>/dev/null
done
kill -0 "$OUTSIDE_PID" 2>/dev/null && echo "sees $OUTSIDE_PID" > "$RATCHET_JOB_OUT/signal.txt"
ls -A /run > "$RATCHET_JOB_OUT/run-$1.txt"
true
`

/** Whether anything, a dangling link included, is at `file`. */
const present = (file) => {
  try {
    lstatSync(file)
    return true
  } catch {
    return false
  }
}

test('F9.1 review H1: a confined build and serve can neither plant a link nor forge a file the runner trusts, nor see another process', { skip: !confinementAvailable() && 'bubblewrap is not available' }, async () => {
  const victimDir = mkdtempSync(join(tmpdir(), 'ratchet-jobs-victim-'))
  try {
    const victim = join(victimDir, 'victim.txt')
    writeFileSync(victim, 'victim\n')
    const outside = outsider()
    const port = await freePort()
    const p = await project({ demo: {
      kind: 'preview', on: ['integration-moved'], cmd: 'sh plant.sh build', serve: 'sh plant.sh serve && exec node server.mjs', port, startSec: 20, drainSec: 0, timeoutSec: 60,
      env: { VICTIM: victim, OUTSIDE_PID: String(outside) },
    } }, { files: { 'server.mjs': SERVER, 'version.txt': 'A', 'plant.sh': PLANT } })
    started.push({ ctx: p.ctx, id: 'demo' })
    const work = p.ctx.paths.jobWork('demo')
    const check = (end) => {
      const runDir = p.ctx.paths.jobRunDir('demo', end.n)
      for (const name of ['job.json', 'build.log', 'serve.log']) assert.ok(lstatSync(join(runDir, name)).isFile(), `run ${end.n}: ${name} is the runner's own file`)
      assert.equal(JSON.parse(readFileSync(join(runDir, 'job.json'), 'utf8')).n, end.n)
      assert.ok(!present(join(runDir, 'out.log')), 'nothing was planted in the run directory')
      for (const name of ['current.json', 'forward.json']) assert.ok(lstatSync(join(work, name)).isFile(), `run ${end.n}: ${name} is the runner's own file`)
      assert.equal(readCurrent(p.ctx, 'demo').n, end.n)
      for (const name of ['current.json.tmp', 'run.lock', join('builds', '9')]) assert.ok(!present(join(work, name)), `run ${end.n}: nothing was planted at ${name}`)
      assert.equal(readJobOutput(join(runDir, 'out'), 'signal.txt'), null, `run ${end.n}: the job cannot see a process outside it`)
      for (const phase of ['build', 'serve']) {
        const seen = readJobOutput(join(runDir, 'out'), `run-${phase}.txt`).split('\n').filter(Boolean)
        assert.ok(seen.every((name) => name === 'systemd'), `run ${end.n} ${phase}: /run holds only the resolver (${seen.join(', ')})`)
      }
      assert.equal(readFileSync(victim, 'utf8'), 'victim\n')
      assert.ok(alive(outside), 'a process outside the job is untouched')
    }
    const first = await runJob(p.ctx, { id: 'demo', trigger: 'integration-moved' })
    assert.equal(first.result, 'ok', JSON.stringify(first))
    check(first)
    const firstInstance = readCurrent(p.ctx, 'demo')
    assert.equal(typeof firstInstance.token, 'string', 'the instance is recorded with its start time')

    await moveTip(p, { 'version.txt': 'B' }, 'B')
    const second = await runJob(p.ctx, { id: 'demo', trigger: 'integration-moved' })
    assert.equal(second.result, 'ok', JSON.stringify(second))
    check(second)
    assert.equal(await fetchText(port), 'B')
    assert.equal(groupAlive(firstInstance.pgid), false, 'the replaced instance was stopped')
    assert.ok(!existsSync(firstInstance.build), 'and its build removed')
  } finally {
    rmSync(victimDir, { recursive: true, force: true })
  }
})

test('F9.2 review H1: a stale current.json (a reused pid, another boot, a path outside the builds) is never signalled or removed', { skip: !confinementAvailable() && 'bubblewrap is not available' }, async () => {
  const victimDir = mkdtempSync(join(tmpdir(), 'ratchet-jobs-victim-'))
  try {
    writeFileSync(join(victimDir, 'keep.txt'), 'kept\n')
    const outside = outsider()
    const port = await freePort()
    const p = await project({ demo: { kind: 'preview', on: ['integration-moved'], serve: 'exec node server.mjs', port, startSec: 20, drainSec: 0, timeoutSec: 60 } },
      { files: { 'server.mjs': SERVER, 'version.txt': 'A' } })
    started.push({ ctx: p.ctx, id: 'demo' })
    const work = p.ctx.paths.jobWork('demo')
    mkdirSync(work, { recursive: true })
    writeFileSync(join(work, 'current.json'), JSON.stringify({ port: 1, pid: outside, pgid: outside, token: 'another-boot/ticks:1', n: 1, commit: 'a'.repeat(40), build: victimDir }))
    const end = await runJob(p.ctx, { id: 'demo', trigger: 'integration-moved' })
    assert.equal(end.result, 'ok', JSON.stringify(end))
    assert.ok(alive(outside), 'the pid now names another process: it is not signalled')
    assert.ok(existsSync(join(victimDir, 'keep.txt')), 'a directory outside the job\'s builds is not removed')
    assert.equal(await fetchText(port), 'A')
  } finally {
    rmSync(victimDir, { recursive: true, force: true })
  }
})

test('F9.1 review: the job lock names its holder by pid and start time; a reused pid does not hold it', { skip: process.platform !== 'linux' && 'Linux: /proc' }, async () => {
  const p = await project({ unit: { kind: 'command', on: ['demand'], cmd: 'true' } })
  const lock = join(p.ctx.paths.jobWork('unit'), 'run.lock')
  mkdirSync(dirname(lock), { recursive: true })
  writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'another-boot/ticks:1' }))
  assert.equal(jobRunning(p.ctx, 'unit'), false, 'a live pid with another start time is not the holder')
  assert.equal((await runJob(p.ctx, { id: 'unit' })).result, 'ok')
  const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
  writeFileSync(lock, JSON.stringify({ pid: process.pid, token: `${boot}/${processInfo(process.pid).startToken}` }))
  assert.equal(jobRunning(p.ctx, 'unit'), true)
  assert.deepEqual(await runJob(p.ctx, { id: 'unit' }), { skipped: 'running' })
  rmSync(lock)
})

test('F9.1 review: a stopped run still ends with job.end; SIGTERM to jobs run kills its command, journals stopped and exits 5', { skip: process.platform !== 'linux' && 'Linux: /proc' }, async () => {
  const p = await project({ slow: { kind: 'command', on: ['demand'], cmd: 'sleep 30.4159', timeoutSec: 60 } })
  const run = spawn(process.execPath, [RATCHET_BIN, 'jobs', 'run', 'slow', '--repo', p.dir], { env: p.ctx.env, stdio: 'ignore' })
  const closed = new Promise((resolve) => run.once('close', resolve))
  await until('its command to run', () => withArg('30.4159').length > 0)
  run.kill('SIGTERM')
  assert.equal(await closed, 5)
  const [end] = ends(p, 'slow')
  assert.deepEqual([end.result, end.reason], ['stopped', 'stopped'])
  assert.deepEqual(withArg('30.4159'), [], 'its command is gone')
  assert.equal(jobRunning(p.ctx, 'slow'), false, 'its lock is released')
})

test('F9.1 review: an unconfined run is not blamed for the branches Ratchet itself moves meanwhile', async () => {
  const p = await project({ unit: { kind: 'command', on: ['demand'], cmd: 'true' } })
  const config = { ...p.ctx.config, jobs: {
    ours: { kind: 'command', on: ['demand'], cmd: `git -C '${p.dir}' update-ref refs/heads/ratchet/probe HEAD`, confine: false },
    theirs: { kind: 'command', on: ['demand'], cmd: `git -C '${p.dir}' update-ref refs/heads/elsewhere HEAD`, confine: false },
  } }
  assert.equal((await runJob({ ...p.ctx, config }, { id: 'ours' })).result, 'ok')
  const theirs = await runJob({ ...p.ctx, config }, { id: 'theirs' })
  assert.deepEqual([theirs.result, theirs.reason], ['trespass', 'changed outside its directories: refs'])
})

const netnsAvailable = spawnSync('bwrap', ['--dev-bind', '/', '/', '--unshare-net', '--', 'true'], { stdio: 'ignore' }).status === 0

test('F9.2 review M2: an instance that listens beyond loopback is stopped and never served', { skip: !netnsAvailable && 'bubblewrap cannot make a network namespace here' }, async () => {
  const OPEN = `import http from 'node:http'
import fs from 'node:fs'
fs.writeFileSync(process.env.RATCHET_JOB_OUT + '/pid', String(process.pid))
http.createServer((req, res) => res.end('open')).listen(Number(process.env.PORT), '0.0.0.0')
`
  const p = await project({ open: { kind: 'preview', on: ['demand'], serve: 'exec node open.mjs', port: await freePort(), startSec: 20, drainSec: 0, timeoutSec: 60, confine: false } },
    { files: { 'open.mjs': OPEN } })
  // The run is in a network namespace of its own, where only loopback exists, so that this test exposes
  // nothing (CLAUDE.md rule 7); bubblewrap cannot nest, so the instance runs unconfined there.
  const run = spawnSync('bwrap', ['--dev-bind', '/', '/', '--unshare-net', '--', process.execPath, RATCHET_BIN, 'jobs', 'run', 'open', '--repo', p.dir, '--json'],
    { env: p.ctx.env, encoding: 'utf8', timeout: 60_000 })
  const end = JSON.parse(run.stdout)
  const runDir = p.ctx.paths.jobRunDir('open', end.n)
  const pid = Number(readJobOutput(join(runDir, 'out'), 'pid'))
  try {
    assert.deepEqual([run.status, end.result, end.reason, end.served], [4, 'failed', 'exposed', null], run.stderr)
    assert.match(JSON.parse(readFileSync(join(runDir, 'job.json'), 'utf8')).detail, /listens beyond loopback \(0\.0\.0\.0:\d+\)/)
    assert.ok(pid > 0)
    assert.equal(alive(pid), false, 'the instance was stopped')
    assert.equal(readCurrent(p.ctx, 'open'), null, 'nothing is served')
  } finally {
    if (pid > 0 && alive(pid)) process.kill(pid, 'SIGKILL')
  }
})

test('F9.1 review: whether the installed timer keeps a cycle\'s jobs running, for jobs list to say so', () => {
  const home = mkdtempSync(join(tmpdir(), 'ratchet-jobs-timer-'))
  try {
    for (const platform of ['linux', 'darwin']) {
      const plan = (jobs) => timerPlan({ repo: '/r', stateDir: '/r/.ratchet', platform, env: { PATH: '/bin', HOME: home }, jobs })
      const install = (jobs) => {
        for (const file of plan(jobs).files) {
          mkdirSync(dirname(file.path), { recursive: true })
          writeFileSync(file.path, file.content)
        }
      }
      assert.equal(installedTimerKeepsJobs(plan(true)), null, `${platform}: no timer installed`)
      install(false)
      assert.equal(installedTimerKeepsJobs(plan(true)), false, `${platform}: a timer installed before the first job stops them`)
      install(true)
      assert.equal(installedTimerKeepsJobs(plan(true)), true, platform)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('F9.1 the timer keeps a cycle\'s jobs alive only when jobs are declared', () => {
  const plan = (jobs) => timerPlan({ repo: '/r', stateDir: '/r/.ratchet', platform: 'linux', env: { PATH: '/bin', HOME: '/h' }, jobs }).files[0].content
  assert.ok(!plan(false).includes('KillMode'), 'without jobs the unit is as before')
  assert.match(plan(true), /^KillMode=process$/m)
  const mac = timerPlan({ repo: '/r', stateDir: '/r/.ratchet', platform: 'darwin', env: { PATH: '/bin', HOME: '/h' }, jobs: true }).files[0].content
  assert.match(mac, /<key>AbandonProcessGroup<\/key>\n {2}<true\/>/)
})

test('F9.1 flow events stand apart from section 5.4\'s table', () => {
  const shared = Object.keys(FLOW_EVENT_FIELDS).filter((type) => Object.hasOwn(EVENT_FIELDS, type))
  assert.deepEqual(shared, [])
})

test('F9.1 ratchet jobs and jobs run, JSON for both, and the capability', async () => {
  const p = await project({ unit: { kind: 'command', on: ['demand'], cmd: 'true' } })
  const cli = async (args) => {
    let stdout = ''
    let stderr = ''
    const code = await main([...args, '--repo', p.dir], { env: p.ctx.env, cwd: p.dir, stdout: { write: (t) => { stdout += t } }, stderr: { write: (t) => { stderr += t } } })
    return { code, stdout, stderr }
  }
  const before = JSON.parse((await cli(['jobs', '--json'])).stdout)
  assert.deepEqual(before.jobs.map(({ id, kind, running, last, due }) => ({ id, kind, running, last, due })), [{ id: 'unit', kind: 'command', running: false, last: null, due: null }])
  const run = await cli(['jobs', 'run', 'unit', '--json'])
  assert.equal(run.code, 0, run.stderr)
  assert.deepEqual([JSON.parse(run.stdout).n, JSON.parse(run.stdout).result], [1, 'ok'])
  assert.equal(JSON.parse((await cli(['jobs', '--json'])).stdout).jobs[0].last.result, 'ok')
  assert.equal((await cli(['jobs', 'run', 'nope'])).code, 3)
  assert.ok(JSON.parse((await cli(['version', '--json'])).stdout).capabilities.includes('jobs'))
})

// Last: a registered kind stays registered for the rest of this process.
test('F9.1 another package contributes a kind: its jobs, its environment and its job.end fields', async () => {
  registerJobKind('probe', {
    jobs: (config) => (config.probeEvery ? {} : { 'probe-hourly': { on: [{ every: '60m' }], cmd: 'echo "$PROBE_SAYS" > "$RATCHET_JOB_OUT/said.txt"; ln -s /etc/hostname "$RATCHET_JOB_OUT/link"; mkfifo "$RATCHET_JOB_OUT/fifo"', timeoutSec: 30 } }),
    env: () => ({ PROBE_SAYS: 'measured' }),
    // What the job wrote is read without following a link or blocking on a FIFO, and only recorded.
    end: ({ outDir }) => ({ said: readJobOutput(outDir, 'said.txt').trim(), link: readJobOutput(outDir, 'link'), fifo: readJobOutput(outDir, 'fifo'), up: readJobOutput(outDir, '../job.json') }),
  })
  const p = await project({})
  assert.deepEqual(Object.keys(declaredJobs(p.ctx.config)), ['probe-hourly'])
  const end = await runJob(p.ctx, { id: 'probe-hourly' })
  assert.equal(end.kind, 'probe')
  assert.equal(end.said, 'measured')
  assert.deepEqual([end.link, end.fifo, end.up], [null, null, null])
  assert.throws(() => declaredJobs({ jobs: { 'probe-hourly': { kind: 'command', on: ['demand'], cmd: 'true' } } }), /declared twice/)
})
