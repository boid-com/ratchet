/**
 * Calling off a wait for the lock (DESIGN.md section 11.7): `--announce-lock` says when a lock-taking
 * command has taken the lock, and SIGUSR2 before that line means the command does nothing, while after it
 * the command runs to its end; a command whose stderr lost its reader runs to its end too. The signal and
 * pipe tests run the real command line in a child process.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { after, describe, test } from 'node:test'
import { CAPABILITIES, main } from '../../src/cli.mjs'
import { RATCHET_BIN, waitFor } from '../helpers/kit.mjs'
import { cleanEnv, cleanup, startProject } from '../helpers/unit-tick.mjs'

after(() => cleanup())

const TOOK = 'ratchet: took the supervisor lock'
const CALLED_OFF = 'ratchet: did not take the supervisor lock: the wait was called off; nothing was changed'

/** Run the command line in this process. */
async function cli(repo, args) {
  let stdout = ''
  let stderr = ''
  const code = await main([...args, '--repo', repo.dir], {
    env: cleanEnv(),
    cwd: repo.dir,
    stdout: { write: (text) => { stdout += text } },
    stderr: { write: (text) => { stderr += text } },
  })
  return { code, stdout, stderr }
}

/** Run the command line in a child process; `stderr()` is what it has written so far. */
function spawned(repo, args) {
  const child = spawn(process.execPath, [RATCHET_BIN, ...args, '--repo', repo.dir], { env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (data) => { stdout += data })
  child.stderr.on('data', (data) => { stderr += data })
  const done = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr })))
  return { child, done, stderr: () => stderr }
}

const count = (text, line) => text.split('\n').filter((l) => l === line).length
const waitingFiles = (repo) => (existsSync(repo.state('waiting')) ? readdirSync(repo.state('waiting')) : [])
/** Everything a command could have changed: the task records and the journal. */
const changes = (repo) => JSON.stringify({ tasks: repo.tasks(), journal: repo.journal().length })
const addX = (check) => ['task', 'add', '--id', 'X', '--title', 'X', '--goal', 'make X', '--check', check]

describe('11.7 calling off a wait for the lock', () => {
  test('--announce-lock: a lock-taking command says once that it took the lock; without it, or without the lock, nothing is said', async () => {
    const repo = await startProject()
    const announced = await cli(repo, ['trust', '--announce-lock'])
    assert.equal(announced.code, 0, announced.stderr)
    assert.equal(count(announced.stderr, TOOK), 1, announced.stderr)

    const quiet = await cli(repo, ['trust'])
    assert.equal(quiet.code, 0, quiet.stderr)
    assert.equal(quiet.stderr.includes('took the supervisor lock'), false)

    const noLock = await cli(repo, ['note', '--announce-lock', '--', 'hello'])
    assert.equal(noLock.code, 0, noLock.stderr)
    assert.equal(noLock.stderr.includes('took the supervisor lock'), false)
    assert.ok(CAPABILITIES.includes('lock.calloff'))
  })

  test('SIGUSR2 while the command waits: it stops waiting, changes nothing and exits 5 without a document', async () => {
    const repo = await startProject()
    await repo.addTask({ id: 'A' })
    const holder = await repo.holdLock()
    try {
      const before = changes(repo)
      const run = spawned(repo, ['task', 'reject', 'A', '--announce-lock', '--json', '--wait', '60'])
      await waitFor(() => run.stderr().includes('waiting for the supervisor lock'), { timeoutMs: 30_000 })
      assert.equal(waitingFiles(repo).length, 1, 'the wait is visible while it lasts')
      run.child.kill('SIGUSR2')
      const r = await run.done
      assert.equal(r.code, 5, r.stderr)
      assert.equal(r.stdout, '')
      assert.equal(count(r.stderr, CALLED_OFF), 1, r.stderr)
      assert.equal(r.stderr.includes(TOOK), false)
      assert.deepEqual(waitingFiles(repo), [])
      assert.equal(changes(repo), before)
      assert.equal(repo.task('A').status, 'ready')
    } finally {
      holder.lock.release()
    }
  })

  test('SIGUSR2 after "took the supervisor lock" is ignored: the command runs to its end', async () => {
    const repo = await startProject()
    const holder = await repo.holdLock()
    // The check runs on the baseline while the command holds the lock (the contract gate), so the work lasts.
    const run = spawned(repo, [...addX('sleep 2; test -f src/X.done'), '--announce-lock', '--wait', '60'])
    await waitFor(() => run.stderr().includes('waiting for the supervisor lock'), { timeoutMs: 30_000 })
    holder.lock.release()
    await waitFor(() => run.stderr().includes(TOOK), { timeoutMs: 30_000 })
    run.child.kill('SIGUSR2')
    const r = await run.done
    assert.equal(r.signal, null)
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stderr.includes('did not take the supervisor lock'), false)
    assert.equal(repo.task('X').status, 'ready')
  })

  test('a client that died does not end its command: with stderr closed it still takes the lock and does its work', async () => {
    const repo = await startProject()
    await repo.addTask({ id: 'A' })
    const holder = await repo.holdLock()
    const run = spawned(repo, ['task', 'reject', 'A', '--announce-lock', '--by', 'ui:owner', '--request', 'r-1', '--wait', '60'])
    await waitFor(() => run.stderr().includes('waiting for the supervisor lock'), { timeoutMs: 30_000 })
    // What a killed client leaves behind: nobody reads the command's stderr any more.
    run.child.stderr.destroy()
    holder.lock.release()
    const r = await run.done
    assert.equal(r.signal, null)
    assert.equal(r.code, 0)
    assert.equal(repo.task('A').status, 'superseded')
    assert.deepEqual(repo.events('human.action').filter((event) => event.request === 'r-1').map((event) => event.action), ['task.reject'])
    assert.equal(repo.hasLock(), false)
  })

  test('SIGUSR2 before the command has started to wait: it never takes the lock and changes nothing', async () => {
    const repo = await startProject()
    const before = changes(repo)
    // In this process: the signal arrives after ratchet's handler is installed, before the wait. Only
    // ratchet's handler is called: the test runner's own one would write a diagnostic report.
    const others = process.listeners('SIGUSR2')
    const pending = cli(repo, addX('test -f src/X.done'))
    for (const handler of process.listeners('SIGUSR2').filter((listener) => !others.includes(listener))) handler('SIGUSR2')
    const r = await pending
    assert.equal(r.code, 5, r.stderr)
    assert.equal(count(r.stderr, CALLED_OFF), 1, r.stderr)
    assert.equal(changes(repo), before)
    assert.equal(repo.hasLock(), false)

    // A child signalled at once dies before ratchet's code runs, or calls the wait off: nothing changes.
    const run = spawned(repo, [...addX('test -f src/X.done'), '--announce-lock'])
    run.child.kill('SIGUSR2')
    const early = await run.done
    assert.ok(early.signal === 'SIGUSR2' || (early.code === 5 && early.stderr.includes(CALLED_OFF)), JSON.stringify(early))
    assert.equal(early.stderr.includes(TOOK), false)
    assert.equal(changes(repo), before)
    assert.deepEqual(waitingFiles(repo), [])
  })
})
