/**
 * NX-20: a signal that reaches a command just as it takes SIGINT, SIGTERM and SIGHUP over from main()'s default
 * handler is not lost. The command's own handlers listen before the default one is removed: with no listener
 * left, Node closes its signal handle, and a signal caught but not yet delivered went with it (a Ctrl-C right
 * after a command queued its request was ignored, and the command waited on).
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { EXIT_IN_HANDS } from '../../src/requests.mjs'
import { ratchetAsync } from '../helpers/kit.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(() => cleanup())

const HANDOVER = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'helpers', 'signal-at-handover.mjs')

/** Run the CLI with `signal` sent to it as the command takes its signals over; resolves to its result. */
function signalledAtHandover(project, signal, args) {
  return ratchetAsync(project, args, { bin: HANDOVER, env: { HANDOVER_SIGNAL: signal } }).done
}

/** A worker that works for eight seconds before it writes its file. */
const SLOW = `note('started', TASK_ID)
await sleep(8000)
write('src/' + TASK_ID + '.txt', 'fixed\\n')`

describe('NX-20 a signal as a command takes its signals over', () => {
  test('ratchet tick: a Ctrl-C at that moment stops the cycle (exit 5); nothing is tried', async () => {
    const project = await startProject({ agents: { w: SLOW } })
    await project.addTask({ id: 'fix', check: { cmd: 'grep -qx fixed src/fix.txt', timeoutSec: 30 } })
    const result = await signalledAtHandover(project, 'SIGINT', ['tick'])
    assert.equal(result.code, 5, result.stderr)
    assert.equal(project.task('fix').status, 'ready')
    assert.deepEqual(project.task('fix').attempts, [])
    assert.equal(project.hasLock(), false, 'the lock is released')
  })

  test('a command waiting for its queued request: a Ctrl-C at that moment withdraws the request (exit 5)', async () => {
    const project = await startProject({ agents: { w: SLOW }, config: { commands: { inbox: 'on' } } })
    await project.addTask({ id: 'fix', check: { cmd: 'grep -qx fixed src/fix.txt', timeoutSec: 30 } })
    const cycle = await project.holdLock({ mode: 'tick' })
    try {
      const result = await signalledAtHandover(project, 'SIGINT', ['task', 'hold', 'fix', 'not now', '--request', 'R-early', '--wait', '3'])
      assert.notEqual(result.code, EXIT_IN_HANDS, `the signal was lost and the command waited on: ${result.stderr}`)
      assert.equal(result.code, 5, result.stderr)
      assert.match(result.stderr, /request R-early was withdrawn: the waiting command was stopped by a signal; nothing was changed/)
      assert.equal(project.task('fix').status, 'ready')
    } finally {
      cycle.lock.release()
    }
  })
})
