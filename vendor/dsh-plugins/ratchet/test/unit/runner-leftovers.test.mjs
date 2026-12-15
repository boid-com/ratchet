/** T1-8: an agent's detached commands must not survive its private scratch checkout. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { initConfig } from '../../src/config.mjs'
import { createContext } from '../../src/context.mjs'
import { processInfo } from '../../src/lock.mjs'
import { createIo, startRunner } from '../../src/runners.mjs'
import { captureScratchProcesses, SCRATCH_PROCESS_ENV, stopScratchProcesses } from '../../src/scratch-processes.mjs'
import { cleanup, tmp } from '../helpers/kit.mjs'

after(cleanup)
const linux = process.platform === 'linux'
const pause = (ms) => new Promise((done) => setTimeout(done, ms))
async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return
    await pause(10)
  }
  assert.ok(predicate(), 'bounded readiness check')
}
const CHILD = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 30000)`
const RUNNER = `
const { spawn } = require('node:child_process')
const { existsSync } = require('node:fs')
const { join } = require('node:path')
const file = join(process.env.RATCHET_OUT_DIR, 'orphan.pid')
const child = spawn(process.execPath, ['-e', ${JSON.stringify(CHILD)}, file], { detached: true, stdio: 'ignore' })
child.unref()
const ready = setInterval(() => { if (existsSync(file)) { clearInterval(ready); process.stdout.write('done') } }, 10)
`
function fixture(role, program = RUNNER) {
  const root = tmp('ratchet-leftover-')
  const repo = join(root, 'repo')
  mkdirSync(repo)
  const ctx = createContext({ repo, stateDir: join(repo, '.ratchet'), config: {
    ...initConfig(), worktreeRoot: join(root, 'work'),
    runners: { c: { preset: 'command', format: 'text', argv: [process.execPath, '-e', program] } },
    monitor: { killGraceSeconds: 0.03 },
  }, env: { ...process.env }, log: () => {} })
  const cwd = ctx.paths.scratch({ purpose: role, taskId: 'A', attempt: 1 })
  mkdirSync(cwd, { recursive: true })
  const io = createIo(ctx, { role, taskId: 'A', attempt: 1 })
  return { ctx, cwd, io }
}
function stop(pid) {
  if (!Number.isInteger(pid)) return
  try { process.kill(pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
}

for (const role of ['worker', 'verifier']) {
  test(`T1-8 a detached ${role} command is gone when its runner completes`, { skip: !linux }, async () => {
    const { ctx, cwd, io } = fixture(role)
    let pid
    try {
      const run = await startRunner(ctx, { runner: 'c', role, cwd, io, taskId: 'A', attempt: 1, prompt: '' }).done
      pid = Number(readFileSync(join(io.outDir, 'orphan.pid'), 'utf8'))
      assert.equal(processInfo(pid).alive, false, `detached pid ${pid} outlived the run`)
      assert.equal(run.ended, 'normal', 'successful cleanup keeps a completed result')
      assert.equal(run.leftover, true, 'cleanup is visible in the run record')
    } finally {
      pid ??= existsSync(join(io.outDir, 'orphan.pid')) ? Number(readFileSync(join(io.outDir, 'orphan.pid'), 'utf8')) : null
      stop(pid)
    }
  })
}

test('T1-8 cleanup never signals pre-existing processes or a sibling checkout', { skip: !linux }, async () => {
  const { ctx, cwd, io } = fixture('verifier')
  const sibling = `${cwd}-other`
  mkdirSync(sibling)
  const existing = spawn(process.execPath, ['-e', CHILD, join(io.outDir, 'existing.pid')], { cwd, detached: true, stdio: 'ignore' })
  const other = spawn(process.execPath, ['-e', CHILD, join(io.outDir, 'other.pid')], { cwd: sibling, detached: true, stdio: 'ignore' })
  let own
  try {
    await until(() => existsSync(join(io.outDir, 'existing.pid')) && existsSync(join(io.outDir, 'other.pid')))
    await startRunner(ctx, { runner: 'c', role: 'verifier', cwd, io, taskId: 'A', attempt: 1, prompt: '' }).done
    own = Number(readFileSync(join(io.outDir, 'orphan.pid'), 'utf8'))
    assert.equal(processInfo(own).alive, false)
    assert.equal(processInfo(existing.pid).alive, true)
    assert.equal(processInfo(other.pid).alive, true)
  } finally {
    own ??= existsSync(join(io.outDir, 'orphan.pid')) ? Number(readFileSync(join(io.outDir, 'orphan.pid'), 'utf8')) : null
    for (const pid of [own, existing.pid, other.pid]) stop(pid)
  }
})

test('T1-8 cleanup preserves an unrelated new process entering the same scratch checkout', { skip: !linux }, async () => {
  const { ctx, cwd, io } = fixture('verifier', `${RUNNER}\nsetInterval(() => {}, 1000)`)
  let own
  let unrelated
  let handle
  try {
    handle = startRunner(ctx, { runner: 'c', role: 'verifier', cwd, io, taskId: 'A', attempt: 1, prompt: '' })
    await until(() => existsSync(join(io.outDir, 'orphan.pid')))
    own = Number(readFileSync(join(io.outDir, 'orphan.pid'), 'utf8'))
    unrelated = spawn(process.execPath, ['-e', CHILD, join(io.outDir, 'unrelated.pid')], { cwd, detached: true, stdio: 'ignore' })
    await until(() => existsSync(join(io.outDir, 'unrelated.pid')))
    handle.kill('aborted')
    await handle.done
    assert.equal(processInfo(own).alive, false, 'the invocation child is cleaned')
    assert.equal(processInfo(unrelated.pid).alive, true, 'sharing a cwd does not prove invocation ownership')
  } finally {
    handle?.kill('aborted')
    await handle?.done
    stop(own)
    stop(unrelated?.pid)
  }
})


function fakeProc(root, pid, cwd, marker, token = '1234') {
  const dir = join(root, String(pid))
  mkdirSync(dir, { recursive: true })
  const fields = Array(20).fill('0')
  fields[0] = 'S'
  fields[19] = token
  writeFileSync(join(dir, 'stat'), `${pid} (test (command)) ${fields.join(' ')}\n`)
  writeFileSync(join(dir, 'environ'), `${SCRATCH_PROCESS_ENV}=${marker}\0`)
  try { unlinkSync(join(dir, 'cwd')) } catch (error) { if (error.code !== 'ENOENT') throw error }
  symlinkSync(cwd, join(dir, 'cwd'))
}

test('T1-8 refuses a shared path or a symlink instead of a private scratch checkout', { skip: !linux }, () => {
  const { ctx, cwd } = fixture('verifier')
  assert.equal(captureScratchProcesses(ctx, ctx.repo), null)
  assert.equal(captureScratchProcesses(ctx, ctx.paths.scratchRoot()), null)
  renameSync(cwd, `${cwd}-moved`)
  symlinkSync(`${cwd}-moved`, cwd)
  assert.equal(captureScratchProcesses(ctx, cwd), null)
})

test('T1-8 each signal requires the same PID, cwd and readable invocation marker', { skip: !linux }, async () => {
  for (const changed of ['pid', 'cwd', 'marker', 'unreadable-marker']) {
    const { ctx, cwd } = fixture('verifier')
    const procRoot = tmp('ratchet-fake-proc-')
    const scope = captureScratchProcesses(ctx, cwd, { procRoot })
    const pid = 1900000001
    fakeProc(procRoot, pid, cwd, scope.marker)
    const calls = []
    const result = await stopScratchProcesses(scope, { graceSeconds: 0, signalProcess: (target, signal) => {
      calls.push([target, signal])
      if (signal === 'SIGCONT') {
        fakeProc(procRoot, pid, changed === 'cwd' ? ctx.repo : cwd, changed === 'marker' ? 'different' : scope.marker, changed === 'pid' ? '2345' : '1234')
        if (changed === 'unreadable-marker') unlinkSync(join(procRoot, String(pid), 'environ'))
      }
    } })
    assert.deepEqual(calls, [[pid, 'SIGCONT']], changed)
    assert.equal(result.gone, changed === 'pid', 'a known process that moved remains unconfirmed')
  }
})

test('T1-8 a missing or merely similar invocation marker never grants signal authority', { skip: !linux }, async () => {
  const { ctx, cwd } = fixture('verifier')
  const procRoot = tmp('ratchet-fake-proc-')
  const scope = captureScratchProcesses(ctx, cwd, { procRoot })
  for (const [i, marker] of [undefined, '', `${scope.marker}-other`].entries()) {
    const pid = 1900000010 + i
    fakeProc(procRoot, pid, cwd, marker)
    if (marker === undefined) unlinkSync(join(procRoot, String(pid), 'environ'))
  }
  const calls = []
  const result = await stopScratchProcesses(scope, { graceSeconds: 0, signalProcess: (...args) => calls.push(args) })
  assert.equal(result.gone, true, 'there were no proven invocation processes')
  assert.deepEqual(calls, [])
})

test('T1-8 a replaced scratch directory revokes signal authority', { skip: !linux }, async () => {
  const { ctx, cwd } = fixture('verifier')
  const procRoot = tmp('ratchet-fake-proc-')
  const scope = captureScratchProcesses(ctx, cwd, { procRoot })
  fakeProc(procRoot, 1900000002, cwd, scope.marker)
  renameSync(cwd, `${cwd}-moved`)
  mkdirSync(cwd)
  const calls = []
  const result = await stopScratchProcesses(scope, { graceSeconds: 0, signalProcess: (...args) => calls.push(args) })
  assert.equal(result.gone, false)
  assert.deepEqual(calls, [])
})

test('T1-8 stopping a runner also cleans a detached command', { skip: !linux }, async () => {
  const { ctx, cwd, io } = fixture('verifier', `${RUNNER}\nsetInterval(() => {}, 1000)`)
  let pid
  try {
    const handle = startRunner(ctx, { runner: 'c', role: 'verifier', cwd, io, taskId: 'A', attempt: 1, prompt: '' })
    await until(() => existsSync(join(io.outDir, 'orphan.pid')))
    pid = Number(readFileSync(join(io.outDir, 'orphan.pid'), 'utf8'))
    handle.kill('aborted')
    const run = await handle.done
    assert.equal(run.killReason, 'aborted')
    assert.equal(processInfo(pid).alive, false)
  } finally { stop(pid) }
})

test('T1-8 unconfirmed scratch cleanup makes a successful exit abnormal', { skip: !linux }, async () => {
  const program = RUNNER.replace("process.stdout.write('done')", "require('node:fs').renameSync(process.cwd(), process.cwd() + '-moved'); process.stdout.write('done')")
  const { ctx, cwd, io } = fixture('verifier', program)
  let pid
  try {
    const run = await startRunner(ctx, { runner: 'c', role: 'verifier', cwd, io, taskId: 'A', attempt: 1, prompt: '' }).done
    pid = Number(readFileSync(join(io.outDir, 'orphan.pid'), 'utf8'))
    assert.notEqual(run.ended, 'normal')
    assert.equal(run.fault, 'cleanup')
    assert.equal(processInfo(pid).alive, true, 'directory identity loss never authorizes a signal')
  } finally { stop(pid) }
})
