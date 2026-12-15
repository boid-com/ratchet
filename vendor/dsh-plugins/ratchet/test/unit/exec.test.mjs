import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { after, describe, test } from 'node:test'
import { validateConfig } from '../../src/config.mjs'
import { RatchetError } from '../../src/errors.mjs'
import {
  DEFAULT_SHELL, DEFAULT_UNDETERMINED_CODES, childEnv, classifyExit, createOutputSink, groupAlive, killGroup,
  procGroupHasLiveMember, runArgv, runCommand, runProjectCommand, spawnProcess,
} from '../../src/exec.mjs'

const created = []
const strays = new Set()

/** A fresh directory whose name contains spaces. */
function tmp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet exec test ')))
  created.push(dir)
  return dir
}

after(() => {
  for (const pid of strays) {
    if (!Number.isInteger(pid) || pid <= 1) continue
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

const sha = (data) => createHash('sha256').update(data).digest('hex')
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Parse a process id printed by a command and remember it for cleanup. Refuses anything that is not a
 * real pid: 0 and negative numbers mean "a whole process group" to kill(2).
 */
function track(text) {
  const pid = Number(String(text).trim())
  assert.ok(Number.isInteger(pid) && pid > 1, `not a process id: ${JSON.stringify(text)}`)
  strays.add(pid)
  return pid
}

/** Poll until `probe()` returns something truthy. */
async function eventually(probe, timeoutMs = 5000) {
  const end = performance.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value) return value
    assert.ok(performance.now() < end, 'eventually: timed out')
    await pause(10)
  }
}

/** Whether a process is running (a zombie waiting to be reaped does not count). */
function isRunning(pid) {
  const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' })
  if (ps.status !== 0) return false
  const stat = ps.stdout.trim()
  return stat !== '' && !stat.startsWith('Z')
}

async function waitUntilStopped(pid, timeoutMs = 3000) {
  const end = performance.now() + timeoutMs
  while (isRunning(pid)) {
    if (performance.now() > end) return false
    await pause(20)
  }
  return true
}

function pgidOf(pid) {
  const ps = spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' })
  return ps.status === 0 ? Number(ps.stdout.trim()) : null
}

/** runCommand with test-sized defaults. */
function sh(cmd, options = {}) {
  return runCommand({ cmd, cwd: options.cwd ?? tmp(), timeoutSec: 20, killGraceSeconds: 0.5, ...options })
}

/** Write a small node script and return its path. */
function script(dir, name, source) {
  const file = join(dir, name)
  writeFileSync(file, source)
  return file
}

const NODE = process.execPath

describe('classifyExit', () => {
  test('exit code 0 passes; other codes fail; the undetermined cases never pass or fail', () => {
    assert.deepEqual(classifyExit({ exitCode: 0 }), { state: 'pass', reason: 'exit' })
    for (const exitCode of [1, 2, 3, 64, 100, 123, 125]) {
      assert.deepEqual(classifyExit({ exitCode }), { state: 'fail', reason: 'exit' }, `exit ${exitCode}`)
    }
    for (const exitCode of [124, 126, 127]) {
      assert.deepEqual(classifyExit({ exitCode }), { state: 'undetermined', reason: 'exit-code' }, `exit ${exitCode}`)
    }
    for (const exitCode of [128, 129, 130, 137, 143, 255]) {
      assert.deepEqual(classifyExit({ exitCode }), { state: 'undetermined', reason: 'exit-code' }, `exit ${exitCode}`)
    }
    assert.deepEqual(classifyExit({ exitCode: null, signal: 'SIGSEGV' }), { state: 'undetermined', reason: 'signal' })
    assert.deepEqual(classifyExit({ spawned: false }), { state: 'undetermined', reason: 'spawn' })
    assert.deepEqual(classifyExit({ exitCode: null, signal: null }), { state: 'undetermined', reason: 'signal' }, 'no status at all')
  })

  test('exit.undeterminedCodes is configurable; >= 128 is undetermined regardless', () => {
    assert.deepEqual(classifyExit({ exitCode: 3 }, [3]), { state: 'undetermined', reason: 'exit-code' })
    assert.deepEqual(classifyExit({ exitCode: 124 }, [3]), { state: 'fail', reason: 'exit' })
    assert.deepEqual(classifyExit({ exitCode: 127 }, []), { state: 'fail', reason: 'exit' })
    assert.deepEqual(classifyExit({ exitCode: 128 }, []), { state: 'undetermined', reason: 'exit-code' })
    assert.deepEqual(classifyExit({ exitCode: 0 }, [0]), { state: 'pass', reason: 'exit' }, 'exit code 0 is always pass')
    assert.deepEqual([...DEFAULT_UNDETERMINED_CODES], [124, 126, 127])
    assert.deepEqual([...DEFAULT_SHELL], ['/bin/sh', '-c'])
  })

  test('a kill outranks the exit status: exit 0 after a timeout, abort or kill is not a pass', () => {
    assert.deepEqual(classifyExit({ exitCode: 0, timedOut: true, killed: true }), { state: 'undetermined', reason: 'timeout' })
    assert.deepEqual(classifyExit({ exitCode: 0, aborted: true, killed: true }), { state: 'undetermined', reason: 'aborted' })
    assert.deepEqual(classifyExit({ exitCode: 0, killed: true }), { state: 'undetermined', reason: 'killed' })
    assert.deepEqual(classifyExit({ exitCode: 1, timedOut: true }), { state: 'undetermined', reason: 'timeout' })
    assert.deepEqual(classifyExit({ signal: 'SIGTERM', timedOut: true }), { state: 'undetermined', reason: 'timeout' })
    assert.deepEqual(classifyExit({ spawned: false, aborted: true }), { state: 'undetermined', reason: 'aborted' })
  })
})

describe('runCommand: tri-state from the exit status', { concurrency: 6 }, () => {
  test('exit code 0 is pass', async () => {
    const result = await sh('exit 0')
    assert.equal(result.state, 'pass')
    assert.equal(result.reason, 'exit')
    assert.equal(result.exitCode, 0)
    assert.equal(result.signal, null)
    assert.equal(result.detail, 'exit code 0')
    assert.equal(result.timedOut, false)
    assert.equal(result.aborted, false)
    assert.equal(result.spawnError, null)
    assert.equal(result.cmd, 'exit 0')
    assert.ok(Number.isInteger(result.ms) && result.ms >= 0)
    assert.ok(Number.isInteger(result.pgid) && result.pgid > 1)
  })

  test('any other ordinary exit code is fail', async () => {
    for (const code of [1, 2, 3, 123, 125]) {
      const result = await sh(`exit ${code}`)
      assert.equal(result.state, 'fail', `exit ${code}`)
      assert.equal(result.reason, 'exit')
      assert.equal(result.exitCode, code)
      assert.equal(result.detail, `exit code ${code}`)
    }
  })

  test('exit codes 124, 126 and 127 are undetermined by default', async () => {
    for (const code of [124, 126, 127]) {
      const result = await sh(`exit ${code}`)
      assert.equal(result.state, 'undetermined', `exit ${code}`)
      assert.equal(result.reason, 'exit-code')
      assert.equal(result.exitCode, code)
    }
  })

  test('exit codes >= 128 are undetermined', async () => {
    for (const code of [128, 130, 143, 255]) {
      const result = await sh(`exit ${code}`)
      assert.equal(result.state, 'undetermined', `exit ${code}`)
      assert.equal(result.exitCode, code)
    }
  })

  test('undeterminedCodes replaces the default list', async () => {
    assert.equal((await sh('exit 3', { undeterminedCodes: [3] })).state, 'undetermined')
    assert.equal((await sh('exit 124', { undeterminedCodes: [3] })).state, 'fail')
    assert.equal((await sh('exit 127', { undeterminedCodes: [] })).state, 'fail')
    assert.equal((await sh('exit 200', { undeterminedCodes: [] })).state, 'undetermined')
  })

  test('a command that does not exist is undetermined, never a failure of the candidate', async () => {
    const result = await sh('definitely-not-a-command-ratchet-xyz --flag')
    assert.equal(result.state, 'undetermined')
    assert.equal(result.exitCode, 127)
    assert.match(result.tail, /not found/i)
  })

  test('a command terminated by a signal is undetermined', async () => {
    for (const name of ['KILL', 'TERM', 'USR1']) {
      const result = await sh(`kill -${name} $$`)
      assert.equal(result.state, 'undetermined', name)
      assert.equal(result.reason, 'signal')
      assert.equal(result.signal, `SIG${name}`)
      assert.equal(result.exitCode, null)
      assert.equal(result.detail, `terminated by SIG${name}`)
    }
  })

  test('a shell that cannot be spawned is undetermined', async () => {
    const result = await sh('exit 0', { shell: ['/nonexistent/ratchet-shell', '-c'] })
    assert.equal(result.state, 'undetermined')
    assert.equal(result.reason, 'spawn')
    assert.equal(result.exitCode, null)
    assert.equal(result.pgid, null)
    assert.match(result.spawnError, /ENOENT/)
    assert.match(result.detail, /^could not start: /)
  })

  test('a missing working directory is undetermined and says so', async () => {
    const cwd = join(tmp(), 'no such dir')
    const result = await sh('exit 0', { cwd })
    assert.equal(result.state, 'undetermined')
    assert.equal(result.reason, 'spawn')
    assert.ok(result.spawnError.includes('working directory not found'))
    assert.ok(result.spawnError.includes(cwd))
  })

  test('a command string the OS cannot accept is undetermined, not an exception', async () => {
    const result = await sh('echo a\0b')
    assert.equal(result.state, 'undetermined')
    assert.equal(result.reason, 'spawn')
    assert.ok(result.spawnError.length > 0)
  })

  test('a blank command is refused: an unconfigured step must never run and "pass"', async () => {
    for (const cmd of ['', '   ', '\n\t', undefined, null, 5]) {
      await assert.rejects(runCommand({ cmd, cwd: tmpdir(), timeoutSec: 5 }), TypeError, JSON.stringify(cmd))
    }
  })

  test('caller mistakes throw: every command needs a timeout, a cwd and a shell', async () => {
    await assert.rejects(runCommand({ cmd: 'exit 0', cwd: tmpdir() }), TypeError)
    await assert.rejects(runCommand({ cmd: 'exit 0', cwd: tmpdir(), timeoutSec: 0 }), TypeError)
    await assert.rejects(runCommand({ cmd: 'exit 0', cwd: tmpdir(), timeoutSec: -1 }), TypeError)
    await assert.rejects(runCommand({ cmd: 'exit 0', cwd: tmpdir(), timeoutSec: NaN }), TypeError)
    await assert.rejects(runCommand({ cmd: 'exit 0', cwd: tmpdir(), timeoutSec: '5' }), TypeError)
    await assert.rejects(runCommand({ cmd: 'exit 0', timeoutSec: 5 }), TypeError)
    await assert.rejects(runCommand({ cmd: 'exit 0', cwd: tmpdir(), timeoutSec: 5, shell: [] }), TypeError)
    await assert.rejects(runCommand({ cmd: 'exit 0', cwd: tmpdir(), timeoutSec: 5, killGraceSeconds: -1 }), TypeError)
    await assert.rejects(runCommand({ cmd: 'exit 0', cwd: tmpdir(), timeoutSec: 5, maxOutputBytes: 0 }), TypeError)
  })

  test('the command is the configured shell argv plus the command string', async () => {
    const viaNode = await sh('process.stdout.write("js " + (6 * 7)); process.exit(7)', { shell: [NODE, '-e'] })
    assert.equal(viaNode.state, 'fail')
    assert.equal(viaNode.exitCode, 7)
    assert.equal(viaNode.tail, 'js 42')
    const strict = await sh('false; echo reached', { shell: ['/bin/sh', '-e', '-c'] })
    assert.equal(strict.state, 'fail')
    assert.equal(strict.tail, '')
  })

  test('it runs in the given directory (spaces and all) with the given environment and no stdin', async () => {
    const cwd = join(tmp(), 'dir with  spaces')
    mkdirSync(cwd)
    const result = await sh('pwd; echo "$RATCHET_EXEC_TEST_VAR"; cat; echo after-cat', {
      cwd,
      env: { PATH: process.env.PATH, RATCHET_EXEC_TEST_VAR: 'value with spaces' },
    })
    assert.equal(result.state, 'pass')
    assert.equal(result.tail, `${cwd}\nvalue with spaces\nafter-cat\n`)
    const scrubbed = await sh('echo "[$HOME]"', { env: { PATH: process.env.PATH } })
    assert.equal(scrubbed.tail, '[]\n', 'env is the complete environment, not an addition')
  })

  test('ms is the run time on the monotonic clock', async () => {
    const result = await sh('sleep 0.3')
    assert.equal(result.state, 'pass')
    assert.ok(result.ms >= 250 && result.ms < 10_000, `ms ${result.ms}`)
  })

  test('a timeout far beyond the timer limit does not fire early', async () => {
    const result = await sh('sleep 0.2; exit 0', { timeoutSec: 5_000_000 })
    assert.equal(result.state, 'pass')
    assert.equal(result.timedOut, false)
  })
})

describe('runCommand: timeout and kill ladder', { concurrency: 6 }, () => {
  test('a command killed by the timeout is undetermined', async () => {
    const started = performance.now()
    const result = await sh('sleep 30', { timeoutSec: 0.3 })
    const elapsed = performance.now() - started
    assert.equal(result.state, 'undetermined')
    assert.equal(result.reason, 'timeout')
    assert.equal(result.timedOut, true)
    assert.equal(result.detail, 'timed out after 0.3 s')
    assert.ok(result.ms >= 280, `killed after only ${result.ms} ms`)
    assert.ok(elapsed < 8000, `took ${elapsed} ms`)
    assert.equal(groupAlive(result.pgid), false)
  })

  test('SIGTERM first: a command that handles it gets to clean up', async () => {
    const dir = tmp()
    const result = await sh('trap "echo cleaned > cleaned.txt; exit 1" TERM; sleep 30 & wait', { cwd: dir, timeoutSec: 1, killGraceSeconds: 8 })
    assert.equal(result.state, 'undetermined')
    assert.equal(result.timedOut, true)
    assert.equal(readFileSync(join(dir, 'cleaned.txt'), 'utf8'), 'cleaned\n')
    assert.ok(result.ms < 6000, 'it did not wait out the grace period')
  })

  test('SIGKILL after the grace period when SIGTERM is ignored', async () => {
    const started = performance.now()
    const result = await sh('trap "" TERM; sleep 30', { timeoutSec: 1, killGraceSeconds: 0.4 })
    const elapsed = performance.now() - started
    assert.equal(result.state, 'undetermined')
    assert.equal(result.reason, 'timeout')
    assert.equal(result.signal, 'SIGKILL')
    assert.ok(result.ms >= 1350, `SIGKILL came after only ${result.ms} ms (timeout 1000 + grace 400)`)
    assert.ok(elapsed < 8000, `took ${elapsed} ms`)
  })

  test('a command that exits 0 when told to stop still timed out: undetermined, not pass', async () => {
    const result = await sh('trap "exit 0" TERM; sleep 30 & wait', { timeoutSec: 1 })
    assert.equal(result.exitCode, 0)
    assert.equal(result.timedOut, true)
    assert.equal(result.state, 'undetermined')
    assert.equal(result.reason, 'timeout')
  })

  test('the timeout kills the whole process group, not just the shell', async () => {
    const result = await sh('sleep 31 & echo $!; sleep 32 & echo $!; wait', { timeoutSec: 1 })
    assert.equal(result.state, 'undetermined')
    const pids = result.tail.trim().split('\n').map(track)
    assert.equal(pids.length, 2)
    for (const pid of pids) {
      assert.equal(await waitUntilStopped(pid), true, `process ${pid} survived the timeout`)
    }
  })

  test('a command that finished in time is not timed out just because the supervisor was busy', async () => {
    const promise = sh('echo done; exit 0', { timeoutSec: 0.3 })
    // Block the event loop past the timeout: the exit and the expired timer are both pending afterwards.
    const until = performance.now() + 900
    while (performance.now() < until) { /* busy */ }
    const result = await promise
    assert.equal(result.timedOut, false)
    assert.equal(result.state, 'pass')
    assert.equal(result.tail, 'done\n')
  })

  test('grace 0 kills at once', async () => {
    const started = performance.now()
    const result = await sh('trap "" TERM; sleep 30', { timeoutSec: 1, killGraceSeconds: 0 })
    assert.equal(result.signal, 'SIGKILL')
    assert.ok(performance.now() - started < 6000)
  })

  test('a command that keeps forking is killed completely by the timeout', async () => {
    const result = await sh('trap "" TERM; while :; do sleep 20 & sleep 0.005; done', { timeoutSec: 0.3, killGraceSeconds: 0.1 })
    assert.equal(result.state, 'undetermined')
    assert.equal(result.timedOut, true)
    assert.equal(groupAlive(result.pgid), false, 'members forked during the kill were killed too')
  })
})

describe('runCommand: decided by the exit status, not by stdio closing', { concurrency: 4 }, () => {
  test('a background process holding the pipe open neither delays nor changes the result, and is killed', async () => {
    const started = performance.now()
    const result = await sh('sleep 30 & echo $!; exit 0')
    const elapsed = performance.now() - started
    assert.equal(result.state, 'pass')
    assert.equal(result.exitCode, 0)
    assert.ok(elapsed < 6000, `waited ${elapsed} ms for a 30 s background process`)
    assert.equal(result.leftover, true)
    const pid = track(result.tail)
    assert.equal(await waitUntilStopped(pid), true, 'what remained of the process group was not killed')
    assert.equal(groupAlive(result.pgid), false)
  })

  test('the same holds for a failing command', async () => {
    const started = performance.now()
    const result = await sh('sleep 30 & echo $!; exit 4')
    assert.equal(result.state, 'fail')
    assert.equal(result.exitCode, 4)
    assert.ok(performance.now() - started < 6000)
    const pid = track(result.tail)
    assert.equal(await waitUntilStopped(pid), true)
  })

  test('leftover processes that ignore SIGTERM are killed after the grace period', async () => {
    const started = performance.now()
    // The trap is set before the fork, so the background process ignores SIGTERM from its first instant.
    const result = await sh('trap "" TERM; sleep 30 & echo $!; exit 0', { killGraceSeconds: 0.3 })
    const elapsed = performance.now() - started
    assert.equal(result.state, 'pass')
    const pid = track(result.tail)
    assert.equal(await waitUntilStopped(pid), true)
    assert.ok(elapsed >= 250 && elapsed < 8000, `took ${elapsed} ms`)
  })

  test('a daemon that left the process group and keeps the pipe cannot hang the executor', async () => {
    const dir = tmp()
    const pidFile = join(dir, 'daemon.pid')
    const daemon = script(dir, 'daemon.mjs', `
      import { spawn } from 'node:child_process'
      import { writeFileSync } from 'node:fs'
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] })
      writeFileSync(process.argv[2], String(child.pid))
      child.unref()
      console.log('before exit')
    `)
    const started = performance.now()
    const result = await sh('"$NODE_BIN" "$DAEMON" "$PID_FILE"', {
      cwd: dir,
      env: { ...process.env, NODE_BIN: NODE, DAEMON: daemon, PID_FILE: pidFile },
    })
    const elapsed = performance.now() - started
    const daemonPid = track(readFileSync(pidFile, 'utf8'))
    assert.equal(result.state, 'pass')
    assert.equal(result.tail, 'before exit\n', 'output written before the exit is still collected')
    assert.ok(elapsed < 6000, `waited ${elapsed} ms for a pipe a daemon holds for 8 s`)
    process.kill(daemonPid, 'SIGKILL')
  })
})

describe('runCommand: process group, onSpawn, abort', { concurrency: 6 }, () => {
  test('the command runs in its own process group, and onSpawn receives that group id at once', async () => {
    const seen = []
    const promise = sh('ps -o pgid= -p $$', { onSpawn: (pgid) => seen.push(pgid) })
    assert.equal(seen.length, 1, 'onSpawn is called synchronously, right after the spawn')
    const result = await promise
    assert.equal(result.state, 'pass')
    const reported = Number(result.tail.trim())
    assert.equal(seen[0], reported, 'onSpawn gives the process-group id the command really has')
    assert.equal(result.pgid, reported)
    assert.notEqual(reported, pgidOf(process.pid), 'not the supervisor\'s own group')
    assert.equal(seen.length, 1)
  })

  test('children of the command share its group', async () => {
    const result = await sh('sh -c "ps -o pgid= -p \\$\\$"; ps -o pgid= -p $$')
    const [child, parent] = result.tail.trim().split('\n').map((line) => Number(line.trim()))
    assert.equal(child, parent)
    assert.equal(parent, result.pgid)
  })

  test('nothing of the group is left when the command has ended', async () => {
    const result = await sh('sleep 30 & sleep 30 & exit 0')
    assert.equal(groupAlive(result.pgid), false)
  })

  test('an AbortSignal kills a running command early; the result is undetermined', async () => {
    const dir = tmp()
    const controller = new AbortController()
    const promise = sh('sleep 30 & echo $! > pid.txt; wait', { cwd: dir, signal: controller.signal })
    const pid = track(await eventually(() => existsSync(join(dir, 'pid.txt')) && readFileSync(join(dir, 'pid.txt'), 'utf8').trim()))
    const started = performance.now()
    controller.abort()
    const result = await promise
    assert.equal(result.state, 'undetermined')
    assert.equal(result.reason, 'aborted')
    assert.equal(result.detail, 'aborted before it finished')
    assert.equal(result.aborted, true)
    assert.equal(result.timedOut, false)
    assert.ok(performance.now() - started < 8000)
    assert.equal(await waitUntilStopped(pid), true)
  })

  test('a signal that is already aborted means the command never starts', async () => {
    const dir = tmp()
    const controller = new AbortController()
    controller.abort()
    let spawned = false
    const result = await sh('echo ran > ran.txt', { cwd: dir, signal: controller.signal, onSpawn: () => { spawned = true } })
    assert.equal(result.state, 'undetermined')
    assert.equal(result.reason, 'aborted')
    assert.equal(result.aborted, true)
    assert.equal(result.pgid, null)
    assert.equal(spawned, false)
    assert.equal(existsSync(join(dir, 'ran.txt')), false)
  })

  test('aborting after the command ended changes nothing', async () => {
    const controller = new AbortController()
    const result = await sh('exit 0', { signal: controller.signal })
    controller.abort()
    assert.equal(result.state, 'pass')
    assert.equal(result.aborted, false)
  })

  test('if onSpawn throws, the command is killed and the error is rethrown', async () => {
    let pgid = null
    const started = performance.now()
    await assert.rejects(
      sh('sleep 30', { onSpawn: (id) => { pgid = id; throw new Error('lock lost') } }),
      /lock lost/,
    )
    assert.ok(performance.now() - started < 8000)
    assert.equal(groupAlive(pgid), false)
  })
})

describe('runCommand: output capture', { concurrency: 6 }, () => {
  test('stdout and stderr go to one file; the result carries its size, hash and tail', async () => {
    const dir = tmp()
    const outputFile = join(dir, 'evidence dir', 'check.out')
    const result = await sh('echo to-stdout; echo to-stderr >&2', { outputFile })
    const content = readFileSync(outputFile, 'utf8')
    assert.deepEqual(content.split('\n').filter(Boolean).sort(), ['to-stderr', 'to-stdout'])
    assert.equal(result.outputFile, outputFile)
    assert.equal(result.outputBytes, 20)
    assert.equal(result.truncated, false)
    assert.equal(result.outputSha256, sha(readFileSync(outputFile)))
    assert.equal(result.tail, content)
    assert.equal(result.outputError, null)
  })

  test('within one stream the order is preserved', async () => {
    const result = await sh('i=0; while [ $i -lt 200 ]; do echo "line $i"; i=$((i+1)); done')
    const lines = result.tail.trim().split('\n')
    assert.equal(lines.length, 200)
    lines.forEach((line, index) => assert.equal(line, `line ${index}`))
  })

  test('without an output file the tail and hash are still produced', async () => {
    const result = await sh('printf abc')
    assert.equal(result.outputFile, null)
    assert.equal(result.tail, 'abc')
    assert.equal(result.outputBytes, 3)
    assert.equal(result.outputSha256, sha('abc'))
  })

  test('a silent command has an empty file and the hash of nothing', async () => {
    const outputFile = join(tmp(), 'silent.out')
    const result = await sh('true', { outputFile })
    assert.equal(statSync(outputFile).size, 0)
    assert.equal(result.outputBytes, 0)
    assert.equal(result.tail, '')
    assert.equal(result.outputSha256, sha(''))
  })

  test('the in-memory tail is bounded to tailChars and holds the end of the output', async () => {
    const result = await sh('awk \'BEGIN { for (i = 0; i < 5000; i++) printf "%09d\\n", i }\'', { tailChars: 100 })
    assert.equal(result.outputBytes, 50_000)
    assert.equal(result.tail.length, 100)
    assert.ok(result.tail.endsWith('000004998\n000004999\n'))
    const none = await sh('echo hello', { tailChars: 0 })
    assert.equal(none.tail, '')
  })

  test('the tail never starts or ends inside a multi-byte character', async () => {
    const result = await sh('i=0; while [ $i -lt 300 ]; do printf "é😀"; i=$((i+1)); done', { tailChars: 51 })
    assert.ok(result.tail.length <= 51)
    assert.ok(result.tail.length >= 49)
    assert.equal(result.tail.includes('�'), false, 'no replacement characters')
    assert.match(result.tail, /^(é|😀)(é😀|😀é)*(é|😀)?$/u)
  })

  test('output beyond maxOutputBytes is cut in the middle: head and tail kept, marked truncated', async () => {
    const outputFile = join(tmp(), 'big.out')
    const cap = 10_000
    const result = await sh('awk \'BEGIN { for (i = 0; i < 20000; i++) printf "%09d\\n", i }\'', { outputFile, maxOutputBytes: cap })
    assert.equal(result.state, 'pass')
    assert.equal(result.truncated, true)
    assert.equal(result.outputBytes, 200_000, 'outputBytes counts everything the command wrote')
    const stored = readFileSync(outputFile)
    assert.ok(stored.length <= cap, `file is ${stored.length} bytes, cap ${cap}`)
    assert.ok(stored.length > cap - 100, 'the cap is used')
    const text = stored.toString('utf8')
    assert.ok(text.startsWith('000000000\n000000001\n'), 'the head is kept')
    assert.ok(text.endsWith('000019998\n000019999\n'), 'the tail is kept')
    const marker = /\n\[ratchet: output truncated, (\d+) bytes omitted\]\n/.exec(text)
    assert.ok(marker, 'the cut is marked')
    const kept = stored.length - marker[0].length
    assert.equal(Number(marker[1]), 200_000 - kept, 'the marker counts the omitted bytes exactly')
    assert.equal(result.outputSha256, sha(stored), 'the hash is of the stored file')
    assert.ok(result.tail.endsWith('000019999\n'))
  })

  test('output of exactly maxOutputBytes is stored whole and not marked', async () => {
    const outputFile = join(tmp(), 'exact.out')
    const result = await sh('awk \'BEGIN { for (i = 0; i < 100; i++) printf "%09d\\n", i }\'', { outputFile, maxOutputBytes: 1000 })
    assert.equal(result.outputBytes, 1000)
    assert.equal(result.truncated, false)
    const stored = readFileSync(outputFile, 'utf8')
    assert.equal(stored.length, 1000)
    assert.ok(stored.startsWith('000000000\n') && stored.endsWith('000000099\n'))
    assert.equal(result.outputSha256, sha(stored))
  })

  test('an output file that cannot be written makes the result undetermined, and the command does not run', async () => {
    const dir = tmp()
    writeFileSync(join(dir, 'blocker'), 'a file where a directory is needed')
    const result = await sh('echo ran > ran.txt', { cwd: dir, outputFile: join(dir, 'blocker', 'check.out') })
    assert.equal(result.state, 'undetermined')
    assert.equal(result.reason, 'output')
    assert.ok(result.outputError.length > 0)
    assert.match(result.detail, /could not be recorded/)
    assert.equal(existsSync(join(dir, 'ran.txt')), false)
  })

  test('a flood of output is bounded in the file while the command runs to its timeout', async () => {
    const outputFile = join(tmp(), 'flood.out')
    const result = await sh('yes ratchet', { outputFile, maxOutputBytes: 50_000, timeoutSec: 0.5 })
    assert.equal(result.state, 'undetermined')
    assert.equal(result.timedOut, true)
    assert.equal(result.truncated, true)
    assert.ok(result.outputBytes > 50_000)
    assert.ok(statSync(outputFile).size <= 50_000)
    assert.equal(result.outputSha256, sha(readFileSync(outputFile)))
  })
})

describe('createOutputSink', () => {
  const marker = (n) => `\n[ratchet: output truncated, ${n} bytes omitted]\n`

  /** Feed `data` to a sink in chunks of the given sizes (cycled) and return the summary and file. */
  function feed(data, { maxBytes, sizes, tailChars = 0 }) {
    const file = join(tmp(), 'sink.out')
    const sink = createOutputSink({ file, maxBytes, tailChars })
    let offset = 0
    let i = 0
    while (offset < data.length) {
      const size = sizes[i % sizes.length]
      sink.write(data.subarray(offset, offset + size))
      offset += size
      i += 1
    }
    const summary = sink.finish()
    return { summary, stored: readFileSync(file) }
  }

  const pattern = (length) => {
    const data = Buffer.alloc(length)
    for (let i = 0; i < length; i += 1) data[i] = 33 + ((i * 7 + (i >> 8)) % 90)
    return data
  }

  test('without a cap everything is stored', () => {
    const data = pattern(300_000)
    const { summary, stored } = feed(data, { maxBytes: Infinity, sizes: [1, 7, 4096, 65_536] })
    assert.ok(stored.equals(data))
    assert.deepEqual(
      { bytes: summary.bytes, fileBytes: summary.fileBytes, truncated: summary.truncated, sha256: summary.sha256, error: summary.error },
      { bytes: 300_000, fileBytes: 300_000, truncated: false, sha256: sha(data), error: null },
    )
  })

  test('at or under the cap the file is the exact output, however it was chunked', () => {
    for (const length of [0, 1, 999, 1000]) {
      for (const sizes of [[1], [3, 5], [1000], [4096]]) {
        const data = pattern(length)
        const { summary, stored } = feed(data, { maxBytes: 1000, sizes })
        assert.ok(stored.equals(data), `length ${length}, chunks ${sizes}`)
        assert.equal(summary.truncated, false)
        assert.equal(summary.bytes, length)
        assert.equal(summary.fileBytes, length)
        assert.equal(summary.sha256, sha(data))
      }
    }
  })

  test('over the cap the file is head + marker + tail, never larger than the cap', () => {
    for (const cap of [200, 1000, 4097]) {
      for (const length of [cap + 1, cap + 37, cap * 3, cap * 40 + 11]) {
        for (const sizes of [[1], [2, 3, 5, 7], [cap], [cap * 50], [65_536]]) {
          const data = pattern(length)
          const { summary, stored } = feed(data, { maxBytes: cap, sizes })
          const label = `cap ${cap}, length ${length}, chunks ${sizes}`
          assert.equal(summary.truncated, true, label)
          assert.equal(summary.bytes, length, label)
          assert.ok(stored.length <= cap, `${label}: stored ${stored.length}`)
          assert.equal(summary.fileBytes, stored.length, label)
          assert.equal(summary.sha256, sha(stored), label)
          const text = stored.toString('latin1')
          const found = /\n\[ratchet: output truncated, (\d+) bytes omitted\]\n/.exec(text)
          assert.ok(found, `${label}: no marker`)
          const head = stored.subarray(0, found.index)
          const tail = stored.subarray(found.index + found[0].length)
          assert.ok(head.length > 0 && tail.length > 0, label)
          assert.ok(head.equals(data.subarray(0, head.length)), `${label}: head differs`)
          assert.ok(tail.equals(data.subarray(length - tail.length)), `${label}: tail differs`)
          assert.equal(Number(found[1]), length - head.length - tail.length, `${label}: omitted count`)
          assert.equal(found[0], marker(length - head.length - tail.length))
        }
      }
    }
  })

  test('a cap too small for the marker keeps head and tail only, exactly at the cap', () => {
    for (const cap of [1, 2, 9, 40, 81]) {
      const data = pattern(500)
      const { summary, stored } = feed(data, { maxBytes: cap, sizes: [13] })
      assert.equal(summary.truncated, true)
      assert.equal(stored.length, cap, `cap ${cap}`)
      const headLength = Math.floor(cap / 2)
      assert.ok(stored.subarray(0, headLength).equals(data.subarray(0, headLength)))
      assert.ok(stored.subarray(headLength).equals(data.subarray(500 - (cap - headLength))))
      assert.equal(summary.sha256, sha(stored))
    }
  })

  test('the memory tail holds the last characters, decoded safely', () => {
    const text = 'αβγδε'.repeat(1000)
    const { summary } = feed(Buffer.from(text, 'utf8'), { maxBytes: Infinity, sizes: [3], tailChars: 12 })
    assert.equal(summary.tail, text.slice(-12))
    const short = feed(Buffer.from('short', 'utf8'), { maxBytes: 100, sizes: [2], tailChars: 4000 })
    assert.equal(short.summary.tail, 'short')
    const capped = feed(Buffer.from('x'.repeat(5000) + 'THE END', 'utf8'), { maxBytes: 100, sizes: [999], tailChars: 7 })
    assert.equal(capped.summary.tail, 'THE END', 'the tail is independent of the file cap')
  })

  test('finish is idempotent, a write after it is a bug, and no file is needed', () => {
    const sink = createOutputSink({ maxBytes: 100, tailChars: 10 })
    sink.write(Buffer.from('hello'))
    const first = sink.finish()
    assert.equal(sink.finish(), first)
    assert.equal(first.sha256, sha('hello'))
    assert.equal(first.tail, 'hello')
    assert.throws(() => sink.write(Buffer.from('more')), /after finish/)
    assert.throws(() => createOutputSink({ maxBytes: 0 }), TypeError)
    assert.throws(() => createOutputSink({ maxBytes: 1.5 }), TypeError)
    assert.throws(() => createOutputSink({ tailChars: -1 }), TypeError)
  })

  test('a file that cannot be opened is reported, not thrown', () => {
    const dir = tmp()
    writeFileSync(join(dir, 'blocker'), 'x')
    const sink = createOutputSink({ file: join(dir, 'blocker', 'out.txt') })
    assert.ok(sink.error instanceof Error)
    sink.write(Buffer.from('data'))
    const summary = sink.finish()
    assert.ok(summary.error instanceof Error)
    assert.equal(summary.bytes, 4)
  })
})

describe('spawnProcess: the lower-level spawn for runners', { concurrency: 6 }, () => {
  test('argv is passed verbatim, with no shell in between', async () => {
    const handle = spawnProcess({ argv: ['printf', '%s|', 'a b', '$HOME', '*', '"q"', "it's", 'x; echo injected'], captureStdout: true })
    const result = await handle.done
    assert.equal(result.spawned, true)
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdout.toString(), 'a b|$HOME|*|"q"|it\'s|x; echo injected|')
  })

  test('stdin text reaches the process and is then closed; stdout and stderr go to their own files', async () => {
    const dir = tmp()
    const stdoutFile = join(dir, 'evidence 1', 'worker.out')
    const stderrFile = join(dir, 'evidence 1', 'worker.err')
    const brief = `# Brief\n${'line of the prompt\n'.repeat(5000)}end`
    const child = script(dir, 'echo.mjs', `
      let text = ''
      process.stdin.on('data', (d) => { text += d })
      process.stdin.on('end', () => { process.stdout.write(text); process.stderr.write('chars: ' + text.length); })
    `)
    const handle = spawnProcess({ argv: [NODE, child], cwd: dir, stdin: brief, stdoutFile, stderrFile })
    assert.ok(Number.isInteger(handle.pid) && handle.pid > 1)
    assert.equal(handle.pgid, handle.pid, 'the process leads its own group')
    const result = await handle.done
    assert.equal(result.exitCode, 0)
    assert.equal(result.signal, null)
    assert.equal(result.killed, false)
    assert.equal(result.killReason, null)
    assert.equal(readFileSync(stdoutFile, 'utf8'), brief)
    assert.equal(readFileSync(stderrFile, 'utf8'), `chars: ${brief.length}`)
    assert.equal(result.stdoutBytes, Buffer.byteLength(brief))
    assert.equal(result.stderrBytes, `chars: ${brief.length}`.length)
    assert.equal(result.outputError, null)
    assert.equal(result.stdout, null, 'nothing is captured in memory unless asked')
  })

  test('with stdin null the process reads end-of-file at once', async () => {
    const result = await spawnProcess({ argv: ['cat'], captureStdout: true }).done
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdout.length, 0)
  })

  test('a process that never reads its stdin does not break the supervisor', async () => {
    const result = await spawnProcess({ argv: ['true'], stdin: 'x'.repeat(2_000_000) }).done
    assert.equal(result.exitCode, 0)
    const failing = await spawnProcess({ argv: ['false'], stdin: 'prompt' }).done
    assert.equal(failing.exitCode, 1)
  })

  test('line callbacks get each line once, in order, including a last line without a newline', async () => {
    const out = []
    const err = []
    const result = await spawnProcess({
      argv: ['sh', '-c', 'printf \'{"type":"session"}\\n\\n{"type":"final"}\'; printf \'warn 1\\nwarn 2\\n\' >&2'],
      onStdoutLine: (line, info) => out.push([line, info.truncated]),
      onStderrLine: (line) => err.push(line),
    }).done
    assert.equal(result.exitCode, 0)
    assert.deepEqual(out, [['{"type":"session"}', false], ['', false], ['{"type":"final"}', false]])
    assert.deepEqual(err, ['warn 1', 'warn 2'])
  })

  test('a multi-byte character split across writes arrives whole', async () => {
    const dir = tmp()
    const child = script(dir, 'split.mjs', `
      const bytes = Buffer.from('caf\\u00e9 \\u{1F600} ok\\nnext\\r\\n')
      for (const byte of bytes) {
        process.stdout.write(Buffer.from([byte]))
        await new Promise((r) => setTimeout(r, 2))
      }
    `)
    const lines = []
    await spawnProcess({ argv: [NODE, child], onStdoutLine: (line) => lines.push(line) }).done
    assert.deepEqual(lines, ['café 😀 ok', 'next\r'])
  })

  test('onOutput reports every chunk of either stream', async () => {
    const seen = { stdout: 0, stderr: 0 }
    const result = await spawnProcess({
      argv: ['sh', '-c', 'printf 12345; printf 123 >&2'],
      onOutput: (stream, bytes) => { seen[stream] += bytes },
    }).done
    assert.deepEqual(seen, { stdout: 5, stderr: 3 })
    assert.equal(result.stdoutBytes, 5)
    assert.equal(result.stderrBytes, 3)
  })

  test('kill(reason) stops the process group and the result says why', async () => {
    const lines = []
    const handle = spawnProcess({ argv: ['sh', '-c', 'sleep 30 & echo $!; wait'], onStdoutLine: (line) => lines.push(line), killGraceSeconds: 0.5 })
    const pid = track(await eventually(() => lines[0]))
    const started = performance.now()
    assert.equal(handle.kill('loop'), true)
    assert.equal(handle.kill('stall'), false, 'a kill is already under way; the first reason stands')
    const result = await handle.done
    assert.equal(result.killed, true)
    assert.equal(result.killReason, 'loop')
    assert.equal(result.timedOut, false)
    assert.equal(result.aborted, false)
    assert.ok(result.signal === 'SIGTERM' || result.exitCode !== 0)
    assert.ok(performance.now() - started < 8000)
    assert.equal(await waitUntilStopped(pid), true)
    assert.equal(handle.kill('late'), false, 'nothing to kill once it has ended')
    assert.equal(groupAlive(handle.pgid), false)
  })

  test('the same kill ladder: SIGTERM, then SIGKILL after the grace period', async () => {
    const dir = tmp()
    const stubborn = script(dir, 'stubborn.mjs', `
      process.on('SIGTERM', () => { process.stdout.write('got SIGTERM\\n') })
      process.stdout.write('ready\\n')
      setInterval(() => {}, 1000)
    `)
    const lines = []
    let ready
    const isReady = new Promise((resolve) => { ready = resolve })
    const handle = spawnProcess({
      argv: [NODE, stubborn],
      killGraceSeconds: 0.4,
      onStdoutLine: (line) => { lines.push(line); if (line === 'ready') ready() },
    })
    await isReady
    const started = performance.now()
    handle.kill('timeout')
    const result = await handle.done
    const elapsed = performance.now() - started
    assert.equal(result.signal, 'SIGKILL')
    assert.equal(result.killed, true)
    assert.ok(lines.includes('got SIGTERM'), 'SIGTERM was delivered first')
    assert.ok(elapsed >= 350 && elapsed < 8000, `SIGKILL after ${elapsed} ms`)
  })

  test('timeoutSec kills with reason "timeout"; an AbortSignal with reason "aborted"', async () => {
    const timed = await spawnProcess({ argv: ['sleep', '30'], timeoutSec: 0.3, killGraceSeconds: 0.5 }).done
    assert.equal(timed.killed, true)
    assert.equal(timed.killReason, 'timeout')
    assert.equal(timed.timedOut, true)
    assert.equal(timed.signal, 'SIGTERM')

    const controller = new AbortController()
    const handle = spawnProcess({ argv: ['sleep', '30'], signal: controller.signal, killGraceSeconds: 0.5 })
    setTimeout(() => controller.abort(), 200)
    const aborted = await handle.done
    assert.equal(aborted.killed, true)
    assert.equal(aborted.killReason, 'aborted')
    assert.equal(aborted.aborted, true)

    const already = new AbortController()
    already.abort()
    const never = spawnProcess({ argv: ['sleep', '30'], signal: already.signal })
    assert.equal(never.pid, null)
    assert.equal(never.kill('x'), false)
    const neverResult = await never.done
    assert.equal(neverResult.spawned, false)
    assert.equal(neverResult.aborted, true)
  })

  test('a program that cannot start is reported, not thrown', async () => {
    const handle = spawnProcess({ argv: ['/nonexistent/ratchet-agent', '--flag'], stdin: 'prompt', captureStdout: true })
    assert.equal(handle.pid, null)
    assert.equal(handle.pgid, null)
    assert.equal(handle.kill('x'), false)
    const result = await handle.done
    assert.equal(result.spawned, false)
    assert.match(result.spawnError, /ENOENT/)
    assert.equal(result.exitCode, null)
    assert.equal(result.killed, false)
  })

  test('exit code and terminating signal are reported as they are', async () => {
    assert.equal((await spawnProcess({ argv: ['sh', '-c', 'exit 42'] }).done).exitCode, 42)
    const signalled = await spawnProcess({ argv: ['sh', '-c', 'kill -USR1 $$'] }).done
    assert.equal(signalled.exitCode, null)
    assert.equal(signalled.signal, 'SIGUSR1')
    assert.equal(signalled.killed, false, 'it was not killed by us')
  })

  test('onSpawn receives the process-group id synchronously', async () => {
    const seen = []
    const handle = spawnProcess({ argv: ['sh', '-c', 'ps -o pgid= -p $$'], captureStdout: true, onSpawn: (pgid) => seen.push(pgid) })
    assert.deepEqual(seen, [handle.pgid])
    const result = await handle.done
    assert.equal(Number(result.stdout.toString().trim()), handle.pgid)
    assert.equal(result.pgid, handle.pgid)
  })

  test('whatever remains of the group is killed when the process ends, without waiting for it', async () => {
    const started = performance.now()
    const handle = spawnProcess({ argv: ['sh', '-c', 'sleep 30 & echo $!; exit 0'], captureStdout: true, killGraceSeconds: 0.5 })
    const result = await handle.done
    assert.equal(result.exitCode, 0)
    assert.equal(result.leftover, true)
    assert.equal(result.killed, false, 'cleaning up leftovers is not a kill of the run')
    assert.ok(performance.now() - started < 6000)
    const pid = track(result.stdout.toString())
    assert.equal(await waitUntilStopped(pid), true)
  })

  test('in-memory capture is bounded and says when it overflowed', async () => {
    const small = await spawnProcess({ argv: ['sh', '-c', 'printf abcdef; printf xyz >&2'], captureStdout: 4, captureStderr: true }).done
    assert.equal(small.stdout.toString(), 'abcd')
    assert.equal(small.stderr.toString(), 'xyz')
    assert.equal(small.captureTruncated, true)
    const fits = await spawnProcess({ argv: ['printf', 'abcdef'], captureStdout: 6 }).done
    assert.equal(fits.stdout.toString(), 'abcdef')
    assert.equal(fits.captureTruncated, false)
  })

  test('maxOutputBytes caps each output file with head and tail kept', async () => {
    const dir = tmp()
    const stdoutFile = join(dir, 'worker.out')
    const result = await spawnProcess({
      argv: ['awk', 'BEGIN { for (i = 0; i < 20000; i++) printf "%09d\\n", i }'],
      stdoutFile,
      maxOutputBytes: 5000,
    }).done
    assert.equal(result.stdoutBytes, 200_000)
    assert.equal(result.stdoutTruncated, true)
    assert.equal(result.stderrTruncated, false)
    const stored = readFileSync(stdoutFile, 'utf8')
    assert.ok(stored.length <= 5000)
    assert.ok(stored.startsWith('000000000\n') && stored.endsWith('000019999\n'))
  })

  test('a line callback that throws kills the run and its error is rethrown from done', async () => {
    const dir = tmp()
    const stdoutFile = join(dir, 'worker.out')
    const handle = spawnProcess({
      argv: ['sh', '-c', 'echo first; sleep 30'],
      stdoutFile,
      killGraceSeconds: 0.5,
      onStdoutLine: () => { throw new Error('parser exploded') },
    })
    const started = performance.now()
    await assert.rejects(handle.done, /parser exploded/)
    assert.ok(performance.now() - started < 8000)
    assert.equal(groupAlive(handle.pgid), false)
    assert.equal(readFileSync(stdoutFile, 'utf8'), 'first\n', 'the output file is closed with what arrived')
  })

  test('bad arguments throw synchronously', () => {
    assert.throws(() => spawnProcess({ argv: [] }), TypeError)
    assert.throws(() => spawnProcess({ argv: 'sleep 1' }), TypeError)
    assert.throws(() => spawnProcess({ argv: [''] }), TypeError)
    assert.throws(() => spawnProcess({ argv: ['x', 5] }), TypeError)
    assert.throws(() => spawnProcess({ argv: ['true'], stdin: 5 }), TypeError)
    assert.throws(() => spawnProcess({ argv: ['true'], timeoutSec: 0 }), TypeError)
    assert.throws(() => spawnProcess({ argv: ['true'], killGraceSeconds: -1 }), TypeError)
    assert.throws(() => spawnProcess({ argv: ['true'], captureStdout: -1 }), TypeError)
    const dir = tmp()
    writeFileSync(join(dir, 'blocker'), 'x')
    assert.throws(() => spawnProcess({ argv: ['true'], stdoutFile: join(dir, 'blocker', 'out') }))
  })
})

describe('killGroup', { concurrency: 4 }, () => {
  /** Start a detached shell (its own process group) and wait until it prints "ready". */
  async function startGroup(shellCommand) {
    const child = spawn('sh', ['-c', shellCommand], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
    strays.add(child.pid)
    const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
    let text = ''
    await new Promise((resolve) => {
      child.stdout.on('data', (d) => {
        text += d
        if (text.includes('ready')) resolve()
      })
    })
    return { pgid: child.pid, exited, output: () => text }
  }

  test('SIGTERM ends a cooperative group; no SIGKILL is needed', async () => {
    const group = await startGroup('sleep 30 & echo ready; wait')
    assert.equal(groupAlive(group.pgid), true)
    const result = await killGroup(group.pgid, 5)
    assert.deepEqual(result, { existed: true, forced: false, gone: true })
    assert.equal((await group.exited).signal, 'SIGTERM')
    assert.equal(groupAlive(group.pgid), false)
  })

  test('every member of the group is killed', async () => {
    const group = await startGroup('sleep 31 & echo $!; sleep 32 & echo $!; echo ready; wait')
    const pids = group.output().split('\n').filter((line) => /^\d+$/.test(line)).map(track)
    assert.equal(pids.length, 2)
    await killGroup(group.pgid, 2)
    for (const pid of pids) {
      assert.equal(await waitUntilStopped(pid), true)
    }
  })

  test('SIGKILL after the grace period for a group that ignores SIGTERM', async () => {
    const group = await startGroup('trap "" TERM; echo ready; sleep 30')
    const started = performance.now()
    const result = await killGroup(group.pgid, 0.4)
    const elapsed = performance.now() - started
    assert.deepEqual(result, { existed: true, forced: true, gone: true })
    assert.equal((await group.exited).signal, 'SIGKILL')
    assert.ok(elapsed >= 350 && elapsed < 8000, `took ${elapsed} ms`)
  })

  test('SIGCONT first: a stopped group can react to SIGTERM instead of waiting for SIGKILL', async () => {
    const group = await startGroup('sleep 30 & echo ready; wait')
    process.kill(-group.pgid, 'SIGSTOP')
    await pause(100)
    const started = performance.now()
    const result = await killGroup(group.pgid, 10)
    assert.deepEqual(result, { existed: true, forced: false, gone: true })
    assert.ok(performance.now() - started < 5000, 'it did not need the 10 s grace period')
    assert.equal((await group.exited).signal, 'SIGTERM')
  })

  test('grace 0 goes straight to SIGKILL', async () => {
    const group = await startGroup('trap "" TERM; sleep 30 & echo ready; wait')
    const result = await killGroup(group.pgid, 0)
    assert.deepEqual(result, { existed: true, forced: true, gone: true })
  })

  test('a group that keeps forking is still killed completely', async () => {
    // A group kill is not atomic: a process forked while the signal is delivered misses it. Here the
    // group ignores SIGTERM and forks a new member every few milliseconds, so one SIGKILL is not enough.
    for (let round = 0; round < 3; round += 1) {
      const group = await startGroup('trap "" TERM; echo ready; while :; do sleep 20 & sleep 0.005; done')
      await pause(150)
      const result = await killGroup(group.pgid, 0.1)
      assert.deepEqual(result, { existed: true, forced: true, gone: true }, `round ${round}`)
      assert.equal(groupAlive(group.pgid), false)
      const survivors = spawnSync('ps', ['-A', '-o', 'pgid=,stat='], { encoding: 'utf8' }).stdout.split('\n')
        .map((line) => line.trim().split(/\s+/))
        .filter(([pgid, stat]) => Number(pgid) === group.pgid && stat && !stat.startsWith('Z'))
      assert.equal(survivors.length, 0, `round ${round}: ${survivors.length} members survived`)
    }
  })

  test('a group that does not exist is not an error', async () => {
    const group = await startGroup('echo ready')
    await group.exited
    await pause(50)
    assert.deepEqual(await killGroup(group.pgid, 1), { existed: false, forced: false, gone: true })
    assert.equal(groupAlive(group.pgid), false)
  })

  test('a group in which only an unreaped zombie remains counts as gone', async () => {
    // The parent forks a child into its own process group and never waits for it: the child's group then
    // holds one zombie for as long as the parent lives. macOS and Linux report such a group differently.
    const parent = spawn('perl', ['-e', '$| = 1; my $pid = fork(); if (!$pid) { setpgrp(0, 0); exit 0 } print "$pid\n"; sleep 20'], { stdio: ['ignore', 'pipe', 'inherit'] })
    strays.add(parent.pid)
    const pgid = await new Promise((resolve, reject) => {
      let text = ''
      parent.on('error', reject)
      parent.stdout.on('data', (d) => {
        text += d
        if (text.includes('\n')) resolve(Number(text.trim()))
      })
    })
    assert.ok(Number.isInteger(pgid) && pgid > 1)
    await eventually(() => spawnSync('ps', ['-o', 'stat=', '-p', String(pgid)], { encoding: 'utf8' }).stdout.trim().startsWith('Z'))
    assert.equal(groupAlive(pgid), false)
    const started = performance.now()
    assert.deepEqual(await killGroup(pgid, 10), { existed: false, forced: false, gone: true })
    assert.ok(performance.now() - started < 2000, 'no grace period is spent on a zombie')
    parent.kill('SIGKILL')
  })

  test('ids that cannot be a child process group are refused: never signal everything or ourselves', async () => {
    for (const bad of [0, 1, -1, -500, 1.5, NaN, Infinity, '1234', null, undefined, process.pid]) {
      await assert.rejects(killGroup(bad, 1), (e) => e instanceof RatchetError && e.code === 'E_BAD_PGID', String(bad))
      assert.throws(() => groupAlive(bad), (e) => e instanceof RatchetError && e.code === 'E_BAD_PGID', String(bad))
    }
    await assert.rejects(killGroup(999_999, -1), TypeError)
  })
})

describe('procGroupHasLiveMember: zombies are not a live group (Linux)', () => {
  /** Build a fake /proc with one stat file per process: [pid, comm, state, ppid, pgrp]. */
  function fakeProc(processes) {
    const root = join(tmp(), 'proc')
    mkdirSync(root)
    for (const [pid, comm, state, ppid, pgrp] of processes) {
      mkdirSync(join(root, String(pid)))
      writeFileSync(join(root, String(pid), 'stat'), `${pid} (${comm}) ${state} ${ppid} ${pgrp} ${pgrp} 0 -1 4194560 100 0 0 0 0 0 0 0 20 0 1 0 12345 1000000 100 18446744073709551615\n`)
    }
    mkdirSync(join(root, 'self'))
    mkdirSync(join(root, 'sys'))
    writeFileSync(join(root, 'uptime'), '1 1\n')
    return root
  }

  test('a running or sleeping member makes the group live', () => {
    const root = fakeProc([[1, 'init', 'S', 0, 1], [500, 'sh', 'S', 1, 500], [501, 'sleep', 'S', 500, 500], [600, 'node', 'R', 1, 600]])
    assert.equal(procGroupHasLiveMember(500, root), true)
    assert.equal(procGroupHasLiveMember(600, root), true)
    assert.equal(procGroupHasLiveMember(700, root), false, 'no such group')
  })

  test('a group of zombies only has nothing left to kill', () => {
    const root = fakeProc([[1, 'init', 'S', 0, 1], [501, 'sleep', 'Z', 1, 500], [502, 'sleep', 'Z', 1, 500], [503, 'gone', 'X', 1, 500]])
    assert.equal(procGroupHasLiveMember(500, root), false)
    const mixed = fakeProc([[501, 'sleep', 'Z', 1, 500], [502, 'sleep', 'T', 1, 500]])
    assert.equal(procGroupHasLiveMember(500, mixed), true, 'a stopped process is still alive')
  })

  test('a command name with spaces and parentheses does not confuse the parser', () => {
    const root = fakeProc([[501, 'my (odd) Z 1 999 name) x', 'S', 1, 500], [502, 'a) Z 7 500 (b', 'Z', 1, 777]])
    assert.equal(procGroupHasLiveMember(500, root), true)
    assert.equal(procGroupHasLiveMember(999, root), false)
    assert.equal(procGroupHasLiveMember(777, root), false, 'the real state of 502 is Z')
  })

  test('a process that vanishes mid-scan is skipped; an unreadable /proc means "assume alive"', () => {
    const root = fakeProc([[501, 'sleep', 'S', 1, 500]])
    mkdirSync(join(root, '502'))
    assert.equal(procGroupHasLiveMember(500, root), true)
    assert.equal(procGroupHasLiveMember(123, root), false)
    assert.equal(procGroupHasLiveMember(500, join(root, 'does-not-exist')), true)
  })
})

describe('runArgv: the executor for argv commands', { concurrency: 6 }, () => {
  test('captures stdout and stderr separately and classifies the exit status', async () => {
    const pass = await runArgv({ argv: ['sh', '-c', 'printf out; printf err >&2'], timeoutSec: 10 })
    assert.equal(pass.state, 'pass')
    assert.equal(pass.stdout, 'out')
    assert.equal(pass.stderr, 'err')
    assert.equal(pass.exitCode, 0)
    assert.deepEqual(pass.argv, ['sh', '-c', 'printf out; printf err >&2'])

    const fail = await runArgv({ argv: ['sh', '-c', 'echo no >&2; exit 1'], timeoutSec: 10 })
    assert.equal(fail.state, 'fail')
    assert.equal(fail.stderr, 'no\n')
    assert.equal(fail.detail, 'exit code 1')

    const fatal = await runArgv({ argv: ['sh', '-c', 'exit 128'], timeoutSec: 10 })
    assert.equal(fatal.state, 'undetermined')
    assert.equal(fatal.reason, 'exit-code')
  })

  test('a missing program and a timeout are undetermined', async () => {
    const missing = await runArgv({ argv: ['/nonexistent/ratchet-tool'], timeoutSec: 10 })
    assert.equal(missing.state, 'undetermined')
    assert.equal(missing.reason, 'spawn')
    assert.equal(missing.stdout, '')

    const slow = await runArgv({ argv: ['sleep', '30'], timeoutSec: 0.3, killGraceSeconds: 0.5 })
    assert.equal(slow.state, 'undetermined')
    assert.equal(slow.reason, 'timeout')
    assert.equal(slow.timedOut, true)
    assert.equal(slow.detail, 'timed out after 0.3 s')
  })

  test('stdin, cwd, env and binary output', async () => {
    const dir = join(tmp(), 'cwd with space')
    mkdirSync(dir)
    const echoed = await runArgv({ argv: ['cat'], stdin: 'héllo\n', timeoutSec: 10 })
    assert.equal(echoed.stdout, 'héllo\n')
    const where = await runArgv({ argv: ['pwd'], cwd: dir, timeoutSec: 10 })
    assert.equal(where.stdout, `${dir}\n`)
    const env = await runArgv({ argv: ['sh', '-c', 'printf "%s" "$ONLY"'], env: { PATH: process.env.PATH, ONLY: 'this' }, timeoutSec: 10 })
    assert.equal(env.stdout, 'this')
    const binary = await runArgv({ argv: ['printf', '\\377\\000\\001'], encoding: 'buffer', timeoutSec: 10 })
    assert.ok(Buffer.isBuffer(binary.stdout))
    assert.deepEqual([...binary.stdout], [255, 0, 1])
  })

  test('output that does not fit is undetermined: a truncated answer is never acted on', async () => {
    const result = await runArgv({ argv: ['sh', '-c', 'printf 0123456789'], maxCaptureBytes: 4, timeoutSec: 10 })
    assert.equal(result.exitCode, 0)
    assert.equal(result.state, 'undetermined')
    assert.equal(result.reason, 'output')
    assert.equal(result.captureTruncated, true)
    assert.equal(result.stdout, '0123')
  })

  test('a timeout is required', async () => {
    await assert.rejects(runArgv({ argv: ['true'] }), TypeError)
    await assert.rejects(runArgv({ argv: ['true'], timeoutSec: 0 }), TypeError)
    await assert.rejects(runArgv({ argv: ['true'], timeoutSec: 5, encoding: 'latin1' }), TypeError)
  })
})

describe('childEnv', () => {
  test('the supervisor\'s inputs, an enclosing run\'s role variables and git location variables are not inherited', () => {
    const base = {
      PATH: '/usr/bin', HOME: '/home/u', KEEP: 'yes',
      RATCHET_STATE: '/repo/.ratchet', RATCHET_FAKE_NOW: '2030-01-01T00:00:00Z', RATCHET_TEST: '1', RATCHET_FAULT: 'after-gate',
      RATCHET_ROLE: 'worker', RATCHET_TASK_ID: 'T1', RATCHET_ATTEMPT: '1', RATCHET_OUT_DIR: '/x/out',
      RATCHET_TASK_FILE: '/x/task.json', RATCHET_REPORT_FILE: '/x/report.json', RATCHET_EVENT: 'halt', RATCHET_MESSAGE: 'm',
      GIT_DIR: '/repo/.git', GIT_WORK_TREE: '/repo', GIT_INDEX_FILE: '/repo/.git/index', GIT_OBJECT_DIRECTORY: '/o',
      GIT_ALTERNATE_OBJECT_DIRECTORIES: '/a', GIT_COMMON_DIR: '/c', GIT_NAMESPACE: 'n', GIT_PREFIX: 'p/',
      GIT_AUTHOR_NAME: 'Test Human', GIT_CONFIG_GLOBAL: '/dev/null',
    }
    const snapshot = { ...base }
    const env = childEnv(base)
    assert.deepEqual(env, {
      PATH: '/usr/bin', HOME: '/home/u', KEEP: 'yes', GIT_AUTHOR_NAME: 'Test Human', GIT_CONFIG_GLOBAL: '/dev/null',
    })
    assert.deepEqual(base, snapshot, 'the base is not modified')
    for (const [name, value] of Object.entries(env)) {
      assert.equal(String(value).includes('/repo/.ratchet'), false, `${name} leaks the state directory`)
    }
  })

  test('layers apply in order; null or undefined removes; a layer may set role variables', () => {
    const env = childEnv(
      { PATH: '/usr/bin', A: 'base', B: 'base', C: 'base', RATCHET_ROLE: 'outer' },
      { A: 'config', D: 'config' },
      null,
      undefined,
      { A: 'runner', B: null, C: undefined, RATCHET_ROLE: 'verifier', N: 7 },
    )
    assert.deepEqual(env, { PATH: '/usr/bin', A: 'runner', D: 'config', RATCHET_ROLE: 'verifier', N: '7' })
  })

  test('undefined values in the base are dropped', () => {
    assert.deepEqual(childEnv({ A: '1', B: undefined }), { A: '1' })
    assert.equal(typeof childEnv().PATH, 'string', 'the default base is this process\'s environment')
  })
})

describe('runProjectCommand', { concurrency: 4 }, () => {
  const config = (extra = {}) => validateConfig({ version: 1, verification: { mode: 'off' }, monitor: { killGraceSeconds: 0.5 }, ...extra })

  /** A stand-in for ctx.lock that records what the executor tells it. */
  function fakeLock() {
    const calls = []
    return { calls, addChild: (pgid) => calls.push(['add', pgid]), removeChild: (pgid) => calls.push(['remove', pgid]) }
  }

  test('runs with the configured shell, environment layers and exit-code rule', async () => {
    const dir = tmp()
    const ctx = {
      config: config({ shell: [NODE, '-e'], env: { FROM_CONFIG: 'config', SHARED: 'config' }, exit: { undeterminedCodes: [9] } }),
      env: { PATH: process.env.PATH, FROM_CTX: 'ctx', SHARED: 'ctx', RATCHET_STATE: '/secret/state', RATCHET_TASK_FILE: '/outer/task.json' },
      lock: null,
    }
    const print = 'process.stdout.write(JSON.stringify([process.env.FROM_CTX, process.env.FROM_CONFIG, process.env.SHARED, process.env.EXTRA, process.env.RATCHET_STATE ?? null, process.env.RATCHET_TASK_FILE ?? null]))'
    const result = await runProjectCommand(ctx, { cmd: print, cwd: dir, timeoutSec: 10, env: { EXTRA: 'call', SHARED: 'call' } })
    assert.equal(result.state, 'pass')
    assert.deepEqual(JSON.parse(result.tail), ['ctx', 'config', 'call', 'call', null, null])

    const nine = await runProjectCommand(ctx, { cmd: 'process.exit(9)', cwd: dir, timeoutSec: 10 })
    assert.equal(nine.state, 'undetermined', 'exit.undeterminedCodes comes from the configuration')
    const default127 = await runProjectCommand(ctx, { cmd: 'process.exit(127)', cwd: dir, timeoutSec: 10 })
    assert.equal(default127.state, 'fail', 'and replaces the default list')
  })

  test('the process group is recorded in the lock while the command runs, and removed after', async () => {
    const lock = fakeLock()
    const ctx = { config: config(), env: process.env, lock }
    const result = await runProjectCommand(ctx, { cmd: 'ps -o pgid= -p $$', cwd: tmp(), timeoutSec: 10 })
    const pgid = Number(result.tail.trim())
    assert.deepEqual(lock.calls, [['add', pgid], ['remove', pgid]])
    assert.equal(groupAlive(pgid), false, 'the group is gone by the time it is removed from the lock')

    const timedOut = fakeLock()
    const slow = await runProjectCommand({ config: config(), env: process.env, lock: timedOut }, { cmd: 'sleep 30', cwd: tmp(), timeoutSec: 0.3 })
    assert.equal(slow.state, 'undetermined')
    assert.deepEqual(timedOut.calls.map((c) => c[0]), ['add', 'remove'])
  })

  test('nothing is recorded when the command could not start, and a lock is optional', async () => {
    const lock = fakeLock()
    const ctx = { config: config({ shell: ['/nonexistent/shell', '-c'] }), env: process.env, lock }
    const result = await runProjectCommand(ctx, { cmd: 'exit 0', cwd: tmp(), timeoutSec: 10 })
    assert.equal(result.state, 'undetermined')
    assert.deepEqual(lock.calls, [])

    const noLock = await runProjectCommand({ config: config(), env: process.env, lock: null }, { cmd: 'exit 0', cwd: tmp(), timeoutSec: 10 })
    assert.equal(noLock.state, 'pass')
    const noLockField = await runProjectCommand({ config: config() }, { cmd: 'exit 3', cwd: tmp(), timeoutSec: 10 })
    assert.equal(noLockField.state, 'fail')
  })

  test('output cap and tail size come from limits', async () => {
    const dir = tmp()
    const outputFile = join(dir, 'check.out')
    const ctx = { config: config({ limits: { maxOutputBytes: 2000, outputTailChars: 10 } }), env: process.env, lock: null }
    const result = await runProjectCommand(ctx, { cmd: 'awk \'BEGIN { for (i = 0; i < 1000; i++) printf "%09d\\n", i }\'', cwd: dir, timeoutSec: 10, outputFile })
    assert.equal(result.truncated, true)
    assert.ok(statSync(outputFile).size <= 2000)
    assert.equal(result.tail, '000000999\n')
    assert.equal(result.outputSha256, sha(readFileSync(outputFile)))
  })

  test('if the lock refuses the child, the command is killed and the error surfaces', async () => {
    let seen = null
    const lock = { addChild: (pgid) => { seen = pgid; throw new RatchetError('E_LOCK_LOST', 'token mismatch') }, removeChild: () => { throw new Error('must not be called') } }
    await assert.rejects(
      runProjectCommand({ config: config(), env: process.env, lock }, { cmd: 'sleep 30', cwd: tmp(), timeoutSec: 10 }),
      (e) => e instanceof RatchetError && e.code === 'E_LOCK_LOST',
    )
    assert.equal(groupAlive(seen), false)
  })
})
