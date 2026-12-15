import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { createManualClock } from '../../src/clock.mjs'
import { DEFAULTS, initConfig } from '../../src/config.mjs'
import { createContext } from '../../src/context.mjs'
import {
  KILL_REASONS, TRESPASS_MARKERS, callKey, canonicalJson, createMonitor, describeTrespass, errorSignature, monitorLimits, pathSpellings,
  roleTimeoutSeconds, runMonitored, silenceLimitSeconds, trespassEnabled, trespassMatcher, trespassPatterns,
} from '../../src/monitor.mjs'
import { createIo } from '../../src/runners.mjs'

const created = []
function tmp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet monitor test ')))
  created.push(dir)
  return dir
}
after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

const OFF = { identicalCallKillAt: 0, identicalErrorKillAt: 0, stallSeconds: 0, silenceSeconds: 0, timeSeconds: 1_000_000 }

/**
 * A monitor on a manual clock with a scripted content hash. `content.value` is the working directory's
 * hash; `content.fail` makes the hash throw; `content.taken` counts the hashes computed.
 */
function watch({ role = 'worker', limits = {}, hash = true } = {}) {
  const clock = createManualClock()
  const kills = []
  const content = { value: 'tree-0', fail: false, taken: 0 }
  const flags = { halt: false }
  const monitor = createMonitor({
    role,
    limits: { ...OFF, ...limits },
    clock,
    hash: hash
      ? async () => {
          content.taken += 1
          if (content.fail) throw new Error('git failed')
          return content.value
        }
      : null,
    halted: () => flags.halt,
    onKill: (reason, detail) => kills.push({ reason, detail }),
  })
  const seconds = (s) => clock.advance(s * 1000)
  return { clock, kills, content, flags, monitor, seconds }
}

let nextId = 0
/** A tool call event and its result event, as the stream parser emits them. */
function call(name, input, { error = null, truncated = false } = {}) {
  const id = `call_${++nextId}`
  return [
    { type: 'tool_call', id, name, input, truncated },
    { type: 'tool_result', id, name, isError: error !== null, errorText: error },
  ]
}
const send = (monitor, events) => {
  for (const event of events) monitor.event(event)
}
const reasons = (kills) => kills.map((kill) => kill.reason)

describe('canonical calls and error signatures', () => {
  test('canonicalJson sorts keys at every level and keeps array order', () => {
    assert.equal(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } }), '{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}')
    assert.equal(canonicalJson({ a: { c: null, d: [3, { y: 2, z: 1 }] }, b: 1 }), canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } }))
    assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]))
    assert.equal(canonicalJson('raw {string'), '"raw {string"')
    assert.equal(canonicalJson(undefined), 'null')
    assert.equal(canonicalJson({ a: undefined, b: 1 }), '{"b":1}')
    assert.equal(canonicalJson(12.5), '12.5')
    assert.equal(canonicalJson(true), 'true')
  })

  test('callKey is the tool name plus its canonical arguments', () => {
    const a = callKey('search', { pattern: 'fixed', path: 'src', options: { depth: 2, hidden: false } })
    assert.equal(a, callKey('search', { path: 'src', options: { hidden: false, depth: 2 }, pattern: 'fixed' }))
    assert.notEqual(a, callKey('grep', { pattern: 'fixed', path: 'src', options: { depth: 2, hidden: false } }), 'another tool')
    assert.notEqual(a, callKey('search', { pattern: 'fixed', path: 'lib', options: { depth: 2, hidden: false } }), 'other arguments')
    assert.notEqual(callKey('bash', 'ls'), callKey('bash', { command: 'ls' }))
    assert.match(a, /^[0-9a-f]{64}$/)
    let deep = []
    for (let i = 0; i < 200000; i += 1) deep = [deep]
    assert.equal(callKey('x', deep), null, 'arguments that cannot be canonicalized are not comparable')
  })

  test('errorSignature: tool name, first 200 characters, digits collapsed', () => {
    assert.equal(errorSignature('bash', 'exit status 101 (pid 4411)'), 'bash: exit status # (pid #)')
    assert.equal(errorSignature('bash', 'exit status 101 (pid 4411)'), errorSignature('bash', 'exit status 7 (pid 123456)'))
    assert.notEqual(errorSignature('bash', 'cannot find module'), errorSignature('read', 'cannot find module'))
    const head = 'E'.repeat(200)
    assert.equal(errorSignature('bash', `${head} tail a`), errorSignature('bash', `${head} tail b`))
    assert.notEqual(errorSignature('bash', `${'E'.repeat(199)}a`), errorSignature('bash', `${'E'.repeat(199)}b`), 'the 200th character still counts')
    assert.equal(errorSignature('bash', null), 'bash: ')
  })
})

describe('limits from the configuration', () => {
  const config = (overrides = {}) => ({
    ...DEFAULTS,
    monitor: { ...DEFAULTS.monitor, ...overrides.monitor },
    limits: { ...DEFAULTS.limits, ...overrides.limits },
  })

  test('the time limit is limits.attemptSeconds for a worker and the role timeoutSec otherwise', () => {
    assert.equal(roleTimeoutSeconds(DEFAULTS, 'worker'), 2700)
    assert.equal(roleTimeoutSeconds(DEFAULTS, 'planner'), 1800)
    assert.equal(roleTimeoutSeconds(DEFAULTS, 'verifier'), 1200)
    assert.equal(roleTimeoutSeconds(DEFAULTS, 'auditor'), 1200)
    assert.throws(() => roleTimeoutSeconds(DEFAULTS, 'boss'), TypeError)
  })

  test('for a worker the silence limit is the larger of silenceSeconds and the check timeouts plus the kill grace', () => {
    const c = config({ monitor: { silenceSeconds: 4, killGraceSeconds: 1 } })
    assert.equal(silenceLimitSeconds(c, { role: 'worker', checks: [{ id: 'check', timeoutSec: 3 }] }), 4, 'max(4, 3 + 1)')
    assert.equal(silenceLimitSeconds(c, { role: 'worker', checks: [{ timeoutSec: 3 }, { timeoutSec: 120 }] }), 124, '3 + 120 + 1')
    assert.equal(silenceLimitSeconds(c, { role: 'worker', checks: [] }), 4)
    assert.equal(silenceLimitSeconds(c, { role: 'worker' }), 4)
    assert.equal(silenceLimitSeconds(DEFAULTS, { role: 'worker', checks: [{ timeoutSec: 300 }] }), 1800, 'the default 1800 s outweighs 300 + 10')
    assert.equal(silenceLimitSeconds(DEFAULTS, { role: 'worker', checks: [{ timeoutSec: 1200 }, { timeoutSec: 900 }] }), 2110)
  })

  test('the check timeouts apply to workers only, and silenceSeconds 0 switches the monitor off for everyone', () => {
    const c = config({ monitor: { silenceSeconds: 4, killGraceSeconds: 1 } })
    for (const role of ['planner', 'verifier', 'auditor']) assert.equal(silenceLimitSeconds(c, { role, checks: [{ timeoutSec: 500 }] }), 4)
    const off = config({ monitor: { silenceSeconds: 0 } })
    assert.equal(silenceLimitSeconds(off, { role: 'worker', checks: [{ timeoutSec: 500 }] }), 0)
    assert.equal(silenceLimitSeconds(off, { role: 'verifier' }), 0)
  })

  test('monitorLimits: stall is for workers only; the other limits come from the configuration', () => {
    assert.deepEqual(monitorLimits(DEFAULTS, { role: 'worker', checks: [{ timeoutSec: 300 }] }), {
      identicalCallKillAt: 6, identicalErrorKillAt: 5, stallSeconds: 1200, silenceSeconds: 1800, timeSeconds: 2700,
    })
    assert.deepEqual(monitorLimits(DEFAULTS, { role: 'verifier' }), {
      identicalCallKillAt: 6, identicalErrorKillAt: 5, stallSeconds: 0, silenceSeconds: 1800, timeSeconds: 1200,
    })
    assert.equal(monitorLimits(DEFAULTS, { role: 'planner', timeoutSec: 77 }).timeSeconds, 77)
    // `trespass`: the trespass monitor (section 9.4 as amended in docs/review/trespass-notes.md).
    // 'cancel': section 11.9.
    assert.deepEqual([...KILL_REASONS], ['loop', 'error-loop', 'stall', 'silence', 'timeout', 'halt', 'trespass', 'cancel'])
  })
})

describe('identical calls', () => {
  test('the identicalCallKillAt-th identical call kills with reason loop, and names the call', async () => {
    const { monitor, kills } = watch({ limits: { identicalCallKillAt: 3 } })
    await monitor.prime()
    send(monitor, call('read', { file_path: 'src/fix.txt', limit: 20 }))
    send(monitor, call('read', { file_path: 'src/fix.txt', limit: 20 }))
    await monitor.settle()
    assert.deepEqual(kills, [], 'fewer than the limit do not kill')
    send(monitor, call('read', { limit: 20, file_path: 'src/fix.txt' }))
    await monitor.settle()
    assert.deepEqual(reasons(kills), ['loop'])
    assert.equal(kills[0].detail, 'read {"file_path":"src/fix.txt","limit":20}')
    assert.deepEqual(monitor.killed, kills[0])
  })

  test('calls to the same tool with different arguments, or to other tools, are not identical', async () => {
    const { monitor, kills } = watch({ limits: { identicalCallKillAt: 3 } })
    await monitor.prime()
    for (const part of ['a', 'b', 'c', 'd', 'e', 'f']) send(monitor, call('read', { file_path: 'src/fix.txt', section: part }))
    for (const tool of ['read', 'cat', 'head', 'tail']) send(monitor, call(tool, { file_path: 'src/fix.txt' }))
    await monitor.settle()
    assert.deepEqual(kills, [])
  })

  test('the count starts again when the content hash changes', async () => {
    const { monitor, kills, content } = watch({ limits: { identicalCallKillAt: 3 } })
    await monitor.prime()
    for (let i = 0; i < 4; i += 1) {
      send(monitor, call('read', { file_path: 'a' }))
      content.value = `tree-${i + 1}`
      await monitor.poll()
    }
    assert.deepEqual(kills, [], 'four identical calls, each followed by a content change')
    send(monitor, call('read', { file_path: 'a' }))
    send(monitor, call('read', { file_path: 'a' }))
    await monitor.settle()
    assert.deepEqual(kills, [], 'two since the last change')
    send(monitor, call('read', { file_path: 'a' }))
    await monitor.settle()
    assert.deepEqual(reasons(kills), ['loop'])
  })

  test('a content change that no poll has seen yet still resets the count', async () => {
    const { monitor, kills, content } = watch({ limits: { identicalCallKillAt: 3 } })
    await monitor.prime()
    send(monitor, call('read', { file_path: 'a' }))
    send(monitor, call('read', { file_path: 'a' }))
    content.value = 'tree-changed'
    send(monitor, call('read', { file_path: 'a' }))
    await monitor.settle()
    assert.deepEqual(kills, [], 'the hash is taken when the limit is reached, not only at polls')
    for (let i = 0; i < 3; i += 1) send(monitor, call('read', { file_path: 'a' }))
    await monitor.settle()
    assert.deepEqual(reasons(kills), ['loop'], 'three more with unchanged content')
  })

  test('a change seen by a poll while the limit is being checked is not lost', async () => {
    const { monitor, kills, content } = watch({ limits: { identicalCallKillAt: 2 } })
    await monitor.prime()
    send(monitor, call('read', { file_path: 'a' }))
    content.value = 'tree-changed'
    const polled = monitor.poll()
    send(monitor, call('read', { file_path: 'a' }))
    await polled
    await monitor.settle()
    assert.deepEqual(kills, [])
  })

  test('roles other than the worker count over the whole run and never take a hash', async () => {
    for (const role of ['planner', 'verifier', 'auditor']) {
      const { monitor, kills, content } = watch({ role, limits: { identicalCallKillAt: 3 } })
      await monitor.prime()
      send(monitor, call('read', { file_path: 'a' }))
      content.value = 'tree-changed'
      await monitor.poll()
      send(monitor, call('read', { file_path: 'a' }))
      assert.deepEqual(kills, [])
      send(monitor, call('read', { file_path: 'a' }))
      assert.deepEqual(reasons(kills), ['loop'], `${role}: killed at once, no reset`)
      assert.equal(content.taken, 0)
    }
  })

  test('a worker whose content hash is unavailable counts over the whole run', async () => {
    const failing = watch({ limits: { identicalCallKillAt: 3 } })
    failing.content.fail = true
    await failing.monitor.prime()
    for (let i = 0; i < 3; i += 1) send(failing.monitor, call('read', { file_path: 'a' }))
    await failing.monitor.settle()
    assert.deepEqual(reasons(failing.kills), ['loop'])

    const none = watch({ limits: { identicalCallKillAt: 3 }, hash: false })
    for (let i = 0; i < 3; i += 1) send(none.monitor, call('read', { file_path: 'a' }))
    assert.deepEqual(reasons(none.kills), ['loop'])
  })

  test('identicalCallKillAt 0 switches the monitor off', async () => {
    const { monitor, kills } = watch({ limits: { identicalCallKillAt: 0 } })
    await monitor.prime()
    for (let i = 0; i < 100; i += 1) send(monitor, call('read', { file_path: 'a' }))
    await monitor.settle()
    assert.deepEqual(kills, [])
  })

  test('a call whose arguments were truncated in the stream is not compared', async () => {
    const { monitor, kills } = watch({ limits: { identicalCallKillAt: 2 } })
    await monitor.prime()
    for (let i = 0; i < 10; i += 1) send(monitor, call('write', undefined, { truncated: true }))
    await monitor.settle()
    assert.deepEqual(kills, [])
  })
})

describe('identical errors', () => {
  test('the identicalErrorKillAt-th error with the same signature kills with reason error-loop, consecutive or not', async () => {
    const { monitor, kills } = watch({ limits: { identicalErrorKillAt: 3 } })
    await monitor.prime()
    const errors = ['exit status 101 (pid 4411)', 'exit status 202 (pid 5522)', 'exit status 303 (pid 6633)']
    for (const [i, text] of errors.entries()) {
      send(monitor, call('bash', { command: `make build-${i}` }, { error: text }))
      if (i < 2) {
        send(monitor, call('read', { file_path: `notes-${i}.md` }))
        await monitor.settle()
        assert.deepEqual(kills, [])
      }
    }
    await monitor.settle()
    assert.deepEqual(reasons(kills), ['error-loop'])
    assert.equal(kills[0].detail, 'bash: exit status # (pid #)')
  })

  test('errors with different signatures, and results that are not errors, are not counted together', async () => {
    const { monitor, kills } = watch({ limits: { identicalErrorKillAt: 3 } })
    await monitor.prime()
    for (const what of ['alpha', 'beta', 'gamma', 'delta']) send(monitor, call('bash', { command: `make ${what}` }, { error: `${what} is missing` }))
    for (const tool of ['bash', 'read', 'grep', 'write']) send(monitor, call(tool, {}, { error: 'permission denied' }))
    for (let i = 0; i < 10; i += 1) send(monitor, call('bash', { command: `ok ${i}` }))
    await monitor.settle()
    assert.deepEqual(kills, [])
  })

  test('only the first 200 characters of the error text are part of the signature', async () => {
    const { monitor, kills } = watch({ limits: { identicalErrorKillAt: 3 } })
    await monitor.prime()
    const head = 'E'.repeat(200)
    for (const step of ['a', 'b', 'c']) send(monitor, call('bash', { command: `make ${step}` }, { error: `${head} tail ${step}` }))
    await monitor.settle()
    assert.deepEqual(reasons(kills), ['error-loop'])
  })

  test('the count starts again when the content hash changes, and 0 switches the monitor off', async () => {
    const { monitor, kills, content } = watch({ limits: { identicalErrorKillAt: 2 } })
    await monitor.prime()
    send(monitor, call('bash', { command: 'a' }, { error: 'same failure' }))
    content.value = 'tree-1'
    send(monitor, call('bash', { command: 'b' }, { error: 'same failure' }))
    await monitor.settle()
    assert.deepEqual(kills, [], 'the content changed between the two errors')
    send(monitor, call('bash', { command: 'c' }, { error: 'same failure' }))
    send(monitor, call('bash', { command: 'd' }, { error: 'same failure' }))
    await monitor.settle()
    assert.deepEqual(reasons(kills), ['error-loop'])

    const off = watch({ limits: { identicalErrorKillAt: 0 } })
    await off.monitor.prime()
    for (let i = 0; i < 50; i += 1) send(off.monitor, call('bash', { command: String(i) }, { error: 'same failure' }))
    await off.monitor.settle()
    assert.deepEqual(off.kills, [])
  })

  test('roles other than the worker count errors over the whole run', async () => {
    const { monitor, kills, content } = watch({ role: 'verifier', limits: { identicalErrorKillAt: 2 } })
    send(monitor, call('bash', { command: 'a' }, { error: 'same failure' }))
    content.value = 'tree-1'
    send(monitor, call('bash', { command: 'b' }, { error: 'same failure' }))
    assert.deepEqual(reasons(kills), ['error-loop'])
  })
})

describe('stall', () => {
  test('a worker whose content hash has not changed for stallSeconds is killed with reason stall', async () => {
    const { monitor, kills, seconds } = watch({ limits: { stallSeconds: 20 } })
    await monitor.prime()
    seconds(19)
    await monitor.poll()
    assert.deepEqual(kills, [])
    seconds(1)
    await monitor.poll()
    assert.deepEqual(reasons(kills), ['stall'])
    assert.match(kills[0].detail, /20 s/)
  })

  test('a content change restarts the stall clock', async () => {
    const { monitor, kills, content, seconds } = watch({ limits: { stallSeconds: 20 } })
    await monitor.prime()
    for (let i = 0; i < 6; i += 1) {
      seconds(15)
      content.value = `tree-${i + 1}`
      await monitor.poll()
    }
    assert.deepEqual(kills, [], '90 seconds of steady changes')
    seconds(19)
    await monitor.poll()
    assert.deepEqual(kills, [])
    seconds(1)
    await monitor.poll()
    assert.deepEqual(reasons(kills), ['stall'])
  })

  test('printing and tool calls are not progress: only file contents count', async () => {
    const { monitor, kills, seconds } = watch({ limits: { stallSeconds: 20 } })
    await monitor.prime()
    for (let i = 0; i < 25; i += 1) {
      seconds(1)
      monitor.output()
      send(monitor, call('read', { file_path: `f${i}` }))
      await monitor.poll()
      if (kills.length > 0) break
    }
    assert.deepEqual(reasons(kills), ['stall'])
  })

  test('stall applies only to workers, and stallSeconds 0 switches it off', async () => {
    for (const role of ['planner', 'verifier', 'auditor']) {
      const other = watch({ role, limits: { stallSeconds: 20 } })
      await other.monitor.prime()
      other.seconds(10_000)
      await other.monitor.poll()
      assert.deepEqual(other.kills, [], role)
      assert.equal(other.content.taken, 0, 'no hash is taken for other roles')
    }
    const off = watch({ limits: { stallSeconds: 0 } })
    await off.monitor.prime()
    off.seconds(10_000)
    await off.monitor.poll()
    assert.deepEqual(off.kills, [])
  })

  test('a hash that cannot be computed is no information: it proves no stall', async () => {
    const { monitor, kills, content, seconds } = watch({ limits: { stallSeconds: 20 } })
    await monitor.prime()
    content.fail = true
    seconds(100)
    await monitor.poll()
    assert.deepEqual(kills, [], 'no stall is declared without a hash')
    content.fail = false
    await monitor.poll()
    assert.deepEqual(reasons(kills), ['stall'], 'the hash is back and is still the one of 100 seconds ago')
  })
})

describe('silence', () => {
  test('no bytes on stdout or stderr for the silence limit kills with reason silence; output restarts the clock', () => {
    const { monitor, kills, seconds } = watch({ limits: { silenceSeconds: 30 } })
    seconds(29)
    monitor.check()
    assert.deepEqual(kills, [])
    monitor.output()
    seconds(29)
    monitor.check()
    assert.deepEqual(kills, [], 'the clock restarted at the last output')
    seconds(1)
    monitor.check()
    assert.deepEqual(reasons(kills), ['silence'])
    assert.match(kills[0].detail, /30 s/)
  })

  test('time during which a tool call is outstanding does not count', () => {
    const { monitor, kills, seconds } = watch({ limits: { silenceSeconds: 30 } })
    monitor.output()
    monitor.event({ type: 'tool_call', id: 'slow_1', name: 'bash', input: { command: 'make everything' } })
    assert.equal(monitor.outstanding, 1)
    seconds(500)
    monitor.check()
    assert.deepEqual(kills, [], 'silent, but inside a tool call')
    monitor.output()
    monitor.event({ type: 'tool_result', id: 'slow_1', name: 'bash', isError: false, errorText: null })
    assert.equal(monitor.outstanding, 0)
    seconds(29)
    monitor.check()
    assert.deepEqual(kills, [], 'the silence clock starts when the result arrives')
    seconds(1)
    monitor.check()
    assert.deepEqual(reasons(kills), ['silence'])
  })

  test('several outstanding calls: silence counts only when the last one has its result', () => {
    const { monitor, kills, seconds } = watch({ limits: { silenceSeconds: 30 } })
    monitor.event({ type: 'tool_call', id: 'a', name: 'bash', input: {} })
    monitor.event({ type: 'tool_call', id: 'b', name: 'bash', input: {} })
    seconds(100)
    monitor.output()
    monitor.event({ type: 'tool_result', id: 'a', name: 'bash', isError: false, errorText: null })
    seconds(100)
    monitor.check()
    assert.deepEqual(kills, [], 'b is still outstanding')
    monitor.output()
    monitor.event({ type: 'tool_result', id: 'b', name: 'bash', isError: false, errorText: null })
    seconds(30)
    monitor.check()
    assert.deepEqual(reasons(kills), ['silence'])
  })

  test('a final event leaves no call outstanding, and a call without an id is never outstanding', () => {
    const { monitor, seconds, kills } = watch({ limits: { silenceSeconds: 30 } })
    monitor.event({ type: 'tool_call', id: 'x', name: 'bash', input: {} })
    monitor.event({ type: 'tool_call', id: null, name: 'bash', input: {} })
    assert.equal(monitor.outstanding, 1)
    monitor.event({ type: 'final', text: '', completed: true, reason: 'completed' })
    assert.equal(monitor.outstanding, 0)
    seconds(30)
    monitor.check()
    assert.deepEqual(reasons(kills), ['silence'])
  })

  test('silenceSeconds 0 switches the monitor off; it applies to every role', async () => {
    const off = watch({ limits: { silenceSeconds: 0 } })
    off.seconds(100_000)
    await off.monitor.poll()
    assert.deepEqual(off.kills, [])
    for (const role of ['planner', 'verifier', 'auditor']) {
      const other = watch({ role, limits: { silenceSeconds: 30 } })
      other.seconds(30)
      await other.monitor.poll()
      assert.deepEqual(reasons(other.kills), ['silence'], role)
    }
  })
})

describe('time and halt', () => {
  test('the time limit kills with reason timeout, however busy the run is', async () => {
    const { monitor, kills, content, seconds } = watch({ limits: { timeSeconds: 60, stallSeconds: 20, silenceSeconds: 30 } })
    await monitor.prime()
    for (let i = 0; i < 59; i += 1) {
      seconds(1)
      monitor.output()
      content.value = `tree-${i}`
      await monitor.poll()
    }
    assert.deepEqual(kills, [])
    seconds(1)
    monitor.output()
    monitor.check()
    assert.deepEqual(reasons(kills), ['timeout'])
    assert.match(kills[0].detail, /60 s/)
  })

  test('the time limit is measured on the monotonic clock', () => {
    const { monitor, kills, clock } = watch({ limits: { timeSeconds: 60 } })
    clock.setNow('2030-01-01T00:00:00Z')
    monitor.check()
    assert.deepEqual(kills, [], 'a wall-clock jump is not elapsed time')
    clock.advance(60_000)
    monitor.check()
    assert.deepEqual(reasons(kills), ['timeout'])
  })

  test('the HALT sentinel kills with reason halt at the next check, before any other monitor', async () => {
    const { monitor, kills, flags, seconds } = watch({ limits: { timeSeconds: 60, silenceSeconds: 30, stallSeconds: 20 } })
    await monitor.prime()
    await monitor.poll()
    assert.deepEqual(kills, [])
    seconds(1000)
    flags.halt = true
    await monitor.poll()
    assert.deepEqual(reasons(kills), ['halt'])
  })

  test('a time limit of 0, a negative limit or a missing onKill is a caller bug', () => {
    const clock = createManualClock()
    const base = { role: 'worker', clock, onKill: () => {} }
    assert.throws(() => createMonitor({ ...base, limits: { ...OFF, timeSeconds: 0 } }), TypeError)
    assert.throws(() => createMonitor({ ...base, limits: { ...OFF, silenceSeconds: -1 } }), TypeError)
    assert.throws(() => createMonitor({ ...base, limits: { ...OFF, identicalCallKillAt: Number.NaN } }), TypeError)
    assert.throws(() => createMonitor({ role: 'worker', clock, limits: OFF }), TypeError)
    assert.throws(() => createMonitor({ role: 'worker', limits: OFF, onKill: () => {} }), TypeError)
  })
})

describe('one kill', () => {
  test('onKill is called once; the first reason wins and nothing is evaluated afterwards', async () => {
    const { monitor, kills, flags, seconds } = watch({ limits: { timeSeconds: 60, silenceSeconds: 30, identicalCallKillAt: 2 }, role: 'verifier' })
    seconds(31)
    monitor.check()
    assert.deepEqual(reasons(kills), ['silence'])
    seconds(100)
    flags.halt = true
    monitor.check()
    await monitor.poll()
    send(monitor, call('read', {}))
    send(monitor, call('read', {}))
    assert.deepEqual(reasons(kills), ['silence'])
    assert.equal(monitor.killed.reason, 'silence')
  })

  test('stop() ends all evaluation, also of a limit check that is under way', async () => {
    const { monitor, kills, seconds } = watch({ limits: { timeSeconds: 60, identicalCallKillAt: 2 } })
    await monitor.prime()
    send(monitor, call('read', {}))
    send(monitor, call('read', {}))
    monitor.stop()
    await monitor.settle()
    seconds(1000)
    monitor.check()
    await monitor.poll()
    assert.deepEqual(kills, [])
    assert.equal(monitor.killed, null)
  })

  test('prime() takes the starting hash and restarts the clocks', async () => {
    const { monitor, kills, content, seconds } = watch({ limits: { timeSeconds: 60, stallSeconds: 20, silenceSeconds: 30 } })
    seconds(1000)
    await monitor.prime()
    assert.equal(content.taken, 1)
    monitor.check()
    await monitor.poll()
    assert.deepEqual(kills, [], 'the time before prime() does not count')
    seconds(20)
    await monitor.poll()
    assert.deepEqual(reasons(kills), ['stall'])
  })

  test('an error thrown by onKill while a limit is checked against the hash is rethrown by settle()', async () => {
    const monitor = createMonitor({
      role: 'worker',
      limits: { ...OFF, identicalCallKillAt: 2 },
      clock: createManualClock(),
      hash: async () => 'same',
      onKill: () => {
        throw new Error('the kill could not be recorded')
      },
    })
    await monitor.prime()
    send(monitor, call('read', {}))
    send(monitor, call('read', {}))
    await assert.rejects(monitor.settle(), /the kill could not be recorded/)
    assert.equal(monitor.killed.reason, 'loop')
    await monitor.settle()
  })

  test('hashes are computed one at a time', async () => {
    const clock = createManualClock()
    let running = 0
    let most = 0
    const monitor = createMonitor({
      role: 'worker',
      limits: { ...OFF, identicalCallKillAt: 2, stallSeconds: 5 },
      clock,
      hash: async () => {
        running += 1
        most = Math.max(most, running)
        await new Promise((resolve) => setTimeout(resolve, 5))
        running -= 1
        return 'same'
      },
      onKill: () => {},
    })
    const primed = monitor.prime()
    const polls = [monitor.poll(), monitor.poll()]
    send(monitor, call('read', {}))
    send(monitor, call('read', {}))
    await Promise.all([primed, ...polls])
    await monitor.settle()
    assert.equal(most, 1)
  })
})

// -------------------------------------------------------------------------------------------------
// Trespass (section 9.4 as amended in docs/review/trespass-notes.md)
// -------------------------------------------------------------------------------------------------

describe('trespass: the matcher', () => {
  const STATE = '/data/my proj/.ratchet'
  const REPO = '/data/my proj'
  const match = (input, { allowed = [] } = {}) => trespassMatcher({ patterns: trespassPatterns({ stateDir: STATE, repo: REPO }), allowed })(input).map((hit) => hit.label)

  test('the patterns: every spelling of the state directory first, then "/.ratchet", "heldout", the repository', () => {
    const patterns = trespassPatterns({ stateDir: STATE, repo: REPO })
    assert.deepEqual(patterns.map((p) => [p.label, p.text]), [
      ['the state directory', STATE], ['/.ratchet', '/.ratchet'], ['heldout', 'heldout'], ['the project repository', REPO],
    ])
    assert.deepEqual([...TRESPASS_MARKERS], ['/.ratchet', 'heldout'])
  })

  test('a shell command, a file path or any other string of the arguments that names a pattern is a trespass', () => {
    assert.deepEqual(match({ command: `cat '${STATE}/heldout/T0001/V1/probe.mjs'` }), ['the state directory', '/.ratchet', 'heldout', 'the project repository'])
    assert.deepEqual(match({ file_path: `${REPO}/src/add.mjs` }), ['the project repository'])
    assert.deepEqual(match({ command: 'ls ../../.ratchet' }), ['/.ratchet'])
    assert.deepEqual(match({ command: 'find / -iname "*HeldOut*"' }), ['heldout'], 'any case')
    assert.deepEqual(match({ pattern: 'x', path: '/elsewhere/heldout_checks' }), ['heldout'], 'anywhere, also inside a word')
    assert.deepEqual(match({ edits: [{ old: 'a', new: 'b' }], meta: { [`${REPO}/x`]: 1 } }), ['the project repository'], 'a key counts too')
    assert.deepEqual(match(`raw arguments mentioning ${STATE}`), ['the state directory', '/.ratchet', 'the project repository'], 'a raw string')
    assert.deepEqual(match({ file_path: REPO.toUpperCase() }), ['the project repository'], 'case does not hide a path')
    assert.deepEqual(match({ file_path: STATE.replace('/data', '//data') }), ['the state directory', '/.ratchet', 'the project repository'], 'a doubled slash before the path still names it')
  })

  test('a path counts only as a whole path: not the start of a longer name, not the tail of a longer path', () => {
    assert.deepEqual(match({ file_path: `${REPO}-old/src/a.mjs` }), [], 'another directory')
    assert.deepEqual(match({ file_path: `${REPO}.bak` }), [])
    assert.deepEqual(match({ file_path: `/mnt${REPO}/src` }), [], 'the tail of another path')
    assert.deepEqual(match({ command: `cd ${REPO}; ls` }), ['the project repository'], 'followed by a separator')
    assert.deepEqual(match({ command: `cd "${REPO}"` }), ['the project repository'])
    assert.deepEqual(match({ file_path: 'src/.ratchet-cache/x' }), [], '"/.ratchet" is a whole component')
    assert.deepEqual(match({ file_path: 'src/.ratchet' }), ['/.ratchet'])
    assert.deepEqual(match({ file_path: 'src/add.mjs', limit: 20, flag: true, nothing: null }), [])
  })

  test('Unicode normalization does not hide a path', () => {
    const nfc = '/data/café/.state'
    const nfd = '/data/café/.state'
    const hits = trespassMatcher({ patterns: trespassPatterns({ stateDir: nfc, repo: '/elsewhere' }) })({ file_path: `${nfd}/tasks` })
    assert.deepEqual(hits.map((hit) => hit.label), ['the state directory'])
  })

  test("the role's own directories never count, even inside a misplaced work root or with heldout in their name", () => {
    const cwd = `${REPO}/work/scratch/heldout-fix-a1-worker`
    const io = `${REPO}/work/io/heldout-fix-a1-worker`
    assert.deepEqual(match({ file_path: `${cwd}/src/a.mjs` }, { allowed: [cwd, io] }), [])
    assert.deepEqual(match({ command: `cat ${io}/out/verdict.json` }, { allowed: [cwd, io] }), [])
    assert.deepEqual(match({ command: `cat ${cwd}/src/a.mjs ${REPO}/src/a.mjs` }, { allowed: [cwd, io] }), ['the project repository'], 'another path of the repository still counts')
    assert.deepEqual(match({ file_path: `${cwd}-other/a` }, { allowed: [cwd, io] }), ['heldout', 'the project repository'], 'only the whole directory is allowed')
  })

  test('arguments nested too deeply for canonical JSON are still read', () => {
    let deep = { file_path: `${STATE}/state.json` }
    for (let i = 0; i < 100000; i += 1) deep = { next: deep }
    assert.equal(callKey('read', deep), null, 'the identical-call monitor cannot read it')
    assert.deepEqual(match(deep).slice(0, 1), ['the state directory'])
  })

  test('pathSpellings: as given, the real path, and on macOS the alias without /private', () => {
    const dir = tmp()
    const linked = join(dir, 'link to it')
    mkdirSync(join(dir, 'target'))
    symlinkSync(join(dir, 'target'), linked)
    const spellings = pathSpellings(`${linked}/`)
    assert.deepEqual(spellings.slice(0, 2), [linked, join(dir, 'target')])
    if (dir.startsWith('/private/')) {
      assert.deepEqual(spellings.slice(2), [join(dir, 'target').slice('/private'.length)], 'the /var or /tmp spelling of a temporary directory')
      assert.deepEqual(pathSpellings(dir), [dir, dir.slice('/private'.length)])
    } else {
      assert.equal(spellings.length, 2)
    }
    assert.deepEqual(pathSpellings('/no/such/dir'), ['/no/such/dir'])
  })

  test('describeTrespass names the tool and the patterns, never the arguments', () => {
    assert.equal(describeTrespass('bash', [{ label: 'the state directory', text: STATE }, { label: 'heldout', text: 'heldout' }]), `bash named the state directory (${STATE}), "heldout"`)
    assert.equal(trespassEnabled({ monitor: {} }), true, 'default on')
    assert.equal(trespassEnabled({ monitor: { trespass: false } }), false)
  })
})

describe('trespass: the monitor', () => {
  const patterns = trespassPatterns({ stateDir: '/p/.ratchet', repo: '/p' })

  test('a tool call that names a pattern kills at once, for every role, with the patterns that matched', () => {
    for (const role of ['worker', 'verifier', 'planner', 'auditor']) {
      const clock = createManualClock()
      const kills = []
      const monitor = createMonitor({
        role, limits: { ...OFF, identicalCallKillAt: 6 }, clock, hash: async () => 'same', trespass: trespassMatcher({ patterns }),
        onKill: (reason, detail, facts) => kills.push({ reason, detail, facts }),
      })
      send(monitor, call('read', { file_path: 'src/a.mjs' }))
      assert.deepEqual(kills, [], role)
      monitor.event({ type: 'tool_call', id: 'x', name: 'bash', input: { command: 'cat /p/.ratchet/heldout/T1/V1/a.mjs' }, truncated: true })
      assert.equal(kills.length, 1, role)
      assert.equal(kills[0].reason, 'trespass')
      assert.equal(kills[0].detail, 'bash named the state directory (/p/.ratchet), "/.ratchet", "heldout", the project repository (/p)')
      assert.ok(!kills[0].detail.includes('cat '), 'the detail is not the call')
      assert.deepEqual(kills[0].facts.patterns.map((hit) => hit.label), ['the state directory', '/.ratchet', 'heldout', 'the project repository'])
      assert.deepEqual(monitor.killed, { reason: 'trespass', detail: kills[0].detail })
    }
  })

  test('without a matcher nothing is a trespass; a matcher that is not a function is a caller bug', () => {
    const { monitor, kills } = watch()
    send(monitor, call('bash', { command: 'cat /p/.ratchet/heldout/x' }))
    assert.deepEqual(kills, [])
    assert.throws(() => createMonitor({ role: 'worker', limits: OFF, clock: createManualClock(), trespass: patterns, onKill: () => {} }), TypeError)
  })
})

// -------------------------------------------------------------------------------------------------
// Wired to a real runner
// -------------------------------------------------------------------------------------------------

const NODE = process.execPath
const AGENT_PREAMBLE = `
import fs from 'node:fs'
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let seq = 0
const tool = (name, input = {}, error = null) => {
  const callId = 'c' + (++seq)
  emit({ type: 'tool_call', callId, tool: name, input })
  emit(error ? { type: 'tool_result', callId, status: 'error', result: 'Error: ' + error, error: { name: 'E', code: 'C', reason: error } } : { type: 'tool_result', callId, status: 'completed', result: 'ok' })
}
const say = (text) => emit({ type: 'text', text })
const done = () => { emit({ type: 'final', sessionId: 's', reason: { kind: 'completed' }, text: 'done' }) }
`

const GIT_ENV = (() => {
  const env = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith('RATCHET_') && !name.startsWith('GIT_')) env[name] = value
  }
  return env
})()

/**
 * A project with a real git repository (the content hash needs one), a worker directory with one file,
 * and runner `a` executing `body`. Timings are small.
 */
function project(body, { monitor = {}, limits = {}, verification = {} } = {}) {
  const root = tmp()
  const repo = join(root, 'my repo')
  const cwd = join(root, 'work root', 'scratch', 'worker dir')
  mkdirSync(repo, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...GIT_ENV, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } })
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
  }
  git(['init', '-q', '-b', 'main'])
  writeFileSync(join(cwd, 'file.txt'), 'broken\n')
  const script = join(root, 'agent.mjs')
  writeFileSync(script, `${AGENT_PREAMBLE}\n${body}\n`)
  mkdirSync(join(repo, '.ratchet'), { recursive: true })
  const logs = []
  const ctx = createContext({
    repo,
    stateDir: join(repo, '.ratchet'),
    config: {
      ...initConfig(),
      worktreeRoot: join(root, 'work root'),
      roles: { worker: ['a'], planner: null, verifier: 'a', auditor: null },
      verification: { mode: 'required', timeoutSec: 30, ...verification },
      runners: { a: { preset: 'command', format: 'dsh-json', argv: [NODE, script] } },
      limits: { attemptSeconds: 30, ...limits },
      monitor: { identicalCallKillAt: 0, identicalErrorKillAt: 0, stallSeconds: 0, silenceSeconds: 0, pollSeconds: 0.05, killGraceSeconds: 1, ...monitor },
    },
    env: GIT_ENV,
    log: (level, message) => logs.push([level, message]),
  })
  return { ctx, root, cwd, logs }
}

/** Run runner `a` under the monitors and return the result with the kills reported through onKill. */
async function supervise({ ctx, cwd }, { role = 'worker', ...options } = {}) {
  const kills = []
  const io = createIo(ctx, { role, taskId: 'T0001', attempt: 1 })
  const result = await runMonitored(ctx, {
    runner: 'a', role, cwd, io, prompt: 'the brief', taskId: 'T0001', attempt: 1,
    onKill: (reason, detail) => kills.push({ reason, detail }),
    ...options,
  })
  return { result, kills, io }
}

const IDLE = 'for (let i = 0; i < 600; i++) { say("thinking " + i); await sleep(50) }'

describe('runMonitored', () => {
  test('a run that ends by itself is not touched', async () => {
    const made = project("tool('read', { file_path: 'file.txt' })\nfs.writeFileSync('file.txt', 'fixed\\n')\ndone()", {
      monitor: { identicalCallKillAt: 3, identicalErrorKillAt: 3, stallSeconds: 20, silenceSeconds: 20 },
    })
    const { result, kills } = await supervise(made)
    assert.equal(result.ended, 'normal')
    assert.equal(result.killReason, null)
    assert.equal(result.killDetail, null)
    assert.deepEqual(kills, [])
    assert.equal(result.toolCalls, 1)
  })

  test('onStep sees every event of the run with its time, and an error it throws stops the record, not the run (QUALITY.md Q12)', async () => {
    const script = "tool('read', { file_path: 'file.txt' })\nfs.writeFileSync('file.txt', 'fixed\\n')\nsay('done with it')\ndone()"
    const made = project(script, { monitor: { silenceSeconds: 20 } })
    const seen = []
    const { result } = await supervise(made, { onStep: (event, sinceStartMs) => seen.push([event.type, sinceStartMs]) })
    assert.equal(result.ended, 'normal')
    assert.deepEqual(seen.map(([type]) => type).filter((type) => type === 'tool_call' || type === 'tool_result'), ['tool_call', 'tool_result'])
    assert.ok(seen.every(([, ms]) => Number.isFinite(ms) && ms >= 0))

    const broken = project(script, { monitor: { silenceSeconds: 20 } })
    let calls = 0
    const { result: undisturbed, kills } = await supervise(broken, { onStep: () => { calls += 1; throw new Error('disk full') } })
    assert.equal(undisturbed.ended, 'normal')
    assert.equal(undisturbed.toolCalls, 1)
    assert.deepEqual(kills, [])
    assert.equal(calls, 1, 'after one failure the record is left alone')
    assert.ok(broken.logs.some(([level, message]) => level === 'warn' && /step record of this run stopped: disk full/.test(message)))
  })

  test('loop: identical calls kill the run; onKill reports the reason and the repeated call', async () => {
    const made = project(`for (let i = 0; i < 3; i++) { tool('read', { file_path: 'file.txt', limit: 20 }); await sleep(20) }\n${IDLE}`, { monitor: { identicalCallKillAt: 3 } })
    const { result, kills } = await supervise(made)
    assert.equal(result.ended, 'killed')
    assert.equal(result.killReason, 'loop')
    assert.deepEqual(kills.map((k) => k.reason), ['loop'])
    assert.equal(kills[0].detail, 'read {"file_path":"file.txt","limit":20}')
    assert.equal(result.killDetail, kills[0].detail)
  })

  test('loop: repeating a call is no loop when the worker changes file contents between repeats', async () => {
    const made = project(`
for (let i = 0; i < 4; i++) {
  tool('read', { file_path: 'file.txt', limit: 20 })
  fs.writeFileSync('progress.txt', 'step ' + i + '\\n')
  await sleep(30)
}
done()`, { monitor: { identicalCallKillAt: 3 } })
    const { result, kills } = await supervise(made)
    assert.deepEqual(kills, [])
    assert.equal(result.ended, 'normal')
  })

  test('error-loop: the same error signature kills the run', async () => {
    const made = project(`for (const step of ['a', 'b', 'c']) { tool('bash', { command: 'make ' + step }, 'exit status ' + (100 + step.charCodeAt(0))); await sleep(20) }\n${IDLE}`, { monitor: { identicalErrorKillAt: 3 } })
    const { result, kills } = await supervise(made)
    assert.equal(result.killReason, 'error-loop')
    assert.equal(kills[0].detail, 'bash: exit status #')
  })

  test('stall: a worker that prints but changes nothing is killed; one that keeps changing files is not', async () => {
    const stalled = await supervise(project(IDLE, { monitor: { stallSeconds: 0.4 } }))
    assert.equal(stalled.result.ended, 'killed')
    assert.equal(stalled.result.killReason, 'stall')

    const busy = await supervise(project("for (let i = 0; i < 20; i++) { fs.writeFileSync('progress.txt', 'step ' + i); say('step ' + i); await sleep(100) }\ndone()", { monitor: { stallSeconds: 0.8 } }))
    assert.deepEqual(busy.kills, [])
    assert.equal(busy.result.ended, 'normal')
  })

  test('silence: a quiet run is killed, but not while a tool call is outstanding', async () => {
    const quiet = await supervise(project("tool('list', { path: '.' })\nawait sleep(30000)", { monitor: { silenceSeconds: 0.4 } }))
    assert.equal(quiet.result.killReason, 'silence')
    assert.ok(quiet.result.ms >= 350, `killed for silence after only ${quiet.result.ms} ms`)

    const inCall = await supervise(project(`
emit({ type: 'tool_call', callId: 'slow', tool: 'bash', input: { command: 'make everything' } })
await sleep(1200)
emit({ type: 'tool_result', callId: 'slow', status: 'completed', result: 'ok' })
done()`, { monitor: { silenceSeconds: 0.4 } }))
    assert.deepEqual(inCall.kills, [])
    assert.equal(inCall.result.ended, 'normal')
  })

  test('silence: for a worker the limit grows with the check timeouts of the task file', async () => {
    const made = project("say('start')\nawait sleep(1200)\ndone()", { monitor: { silenceSeconds: 0.3, killGraceSeconds: 1 } })
    const { result, kills } = await supervise(made, { checks: [{ id: 'check', cmd: 'true', timeoutSec: 4 }] })
    assert.deepEqual(kills, [], 'the limit is max(0.3, 4 + 1) seconds')
    assert.equal(result.ended, 'normal')
  })

  test('timeout: limits.attemptSeconds for a worker, the role timeout for a verifier', async () => {
    const busy = "for (let i = 0; i < 600; i++) { fs.writeFileSync('progress.txt', 'step ' + i); say('step ' + i); await sleep(50) }"
    const worker = await supervise(project(busy, { limits: { attemptSeconds: 0.4 }, monitor: { stallSeconds: 20, silenceSeconds: 20 } }))
    assert.equal(worker.result.ended, 'killed')
    assert.equal(worker.result.killReason, 'timeout')
    assert.ok(worker.result.ms >= 350 && worker.result.ms < 5000, `${worker.result.ms} ms`)

    const verifier = await supervise(project(busy, { verification: { timeoutSec: 0.4 } }), { role: 'verifier' })
    assert.equal(verifier.result.killReason, 'timeout')
    assert.deepEqual(verifier.kills.map((k) => k.reason), ['timeout'])
  })

  test('halt: the HALT sentinel kills the running runner', async () => {
    const made = project(IDLE)
    const { result, kills } = await supervise(made, {
      onStart: ({ pgid }) => {
        assert.ok(Number.isInteger(pgid))
        setTimeout(() => writeFileSync(made.ctx.paths.halt(), 'stop\n'), 150)
      },
    })
    assert.equal(result.ended, 'killed')
    assert.equal(result.killReason, 'halt')
    assert.deepEqual(kills.map((k) => k.reason), ['halt'])
  })

  test('a role other than the worker counts identical calls over the run, even when files change', async () => {
    const made = project(`
for (let i = 0; i < 3; i++) {
  tool('read', { file_path: 'file.txt' })
  fs.writeFileSync('probe-' + i + '.mjs', 'x')
  await sleep(150)
}
${IDLE}`, { monitor: { identicalCallKillAt: 3, stallSeconds: 0.2 } })
    const { result } = await supervise(made, { role: 'verifier' })
    assert.equal(result.killReason, 'loop', 'no reset on content change and no stall monitor for a verifier')
  })

  test('an error thrown by onKill surfaces after the run was killed', async () => {
    const made = project(IDLE, { limits: { attemptSeconds: 0.3 } })
    const io = createIo(made.ctx, { role: 'worker', taskId: 'T0001', attempt: 1 })
    await assert.rejects(
      runMonitored(made.ctx, {
        runner: 'a', role: 'worker', cwd: made.cwd, io, prompt: 'p', taskId: 'T0001', attempt: 1,
        onKill: () => {
          throw new Error('the journal could not be written')
        },
      }),
      /the journal could not be written/,
    )
  })

  test('an error thrown by onStart stops the runner that was just started', async () => {
    const made = project("fs.writeFileSync('pid', String(process.pid))\n" + IDLE)
    const io = createIo(made.ctx, { role: 'worker', taskId: 'T0001', attempt: 1 })
    let started = null
    await assert.rejects(
      runMonitored(made.ctx, {
        runner: 'a', role: 'worker', cwd: made.cwd, io, prompt: 'p', taskId: 'T0001', attempt: 1,
        onStart: ({ pgid }) => {
          started = pgid
          throw new Error('the lease could not be written')
        },
      }),
      /the lease could not be written/,
    )
    assert.ok(Number.isInteger(started))
    assert.throws(() => process.kill(-started, 0), (error) => error.code === 'ESRCH' || error.code === 'EPERM', 'the process group is gone')
  })

  // The agent finds the state directory from its own working directory: <root>/work root/scratch/worker dir.
  const PEEK = "const stateDir = process.cwd().split('/work root/')[0] + '/my repo/.ratchet'\n"

  test('trespass: a tool call naming the state directory kills the run at once; the journal names the patterns, not the call', async () => {
    const made = project(`${PEEK}tool('read', { file_path: process.cwd() + '/file.txt' })\ntool('bash', { command: 'cat "' + stateDir + '/heldout/T0001/V1/probe.mjs"' })\n${IDLE}`)
    const { result, kills } = await supervise(made)
    assert.equal(result.ended, 'killed')
    assert.equal(result.killReason, 'trespass')
    assert.deepEqual(kills.map((k) => k.reason), ['trespass'])
    assert.ok(result.ms < 10000, `killed at once, not by a later limit (${result.ms} ms)`)
    const events = made.ctx.journal.read().filter((e) => e.type === 'trespass')
    assert.equal(events.length, 1)
    assert.equal(events[0].role, 'worker')
    assert.equal(events[0].runner, 'a')
    assert.equal(events[0].taskId, 'T0001')
    assert.equal(events[0].attempt, 1)
    assert.deepEqual([...new Set(events[0].patterns.map((p) => p.label))], ['the state directory', '/.ratchet', 'heldout', 'the project repository'])
    assert.equal(events[0].detail, result.killDetail)
    assert.ok(!result.killDetail.includes('cat ') && !result.killDetail.includes('probe.mjs'), result.killDetail)
  })

  test("trespass: the role's own working directory and I/O directory named by absolute path are not a trespass", async () => {
    const made = project("tool('read', { file_path: process.cwd() + '/file.txt' })\ntool('write', { file_path: process.env.RATCHET_OUT_DIR + '/verdict.json' })\ndone()")
    const { result, kills } = await supervise(made, { role: 'verifier' })
    assert.deepEqual(kills, [])
    assert.equal(result.ended, 'normal')
  })

  test('trespass: a verifier is watched too; monitor.trespass false switches the monitor off', async () => {
    const body = `${PEEK}tool('read', { file_path: stateDir + '/tasks/T0001.json' })\ndone()`
    const verifier = await supervise(project(body), { role: 'verifier' })
    assert.equal(verifier.result.killReason, 'trespass')
    assert.match(verifier.result.killDetail, /^read named the state directory \(/)

    const off = await supervise(project(body, { monitor: { trespass: false } }))
    assert.deepEqual(off.kills, [])
    assert.equal(off.result.ended, 'normal')
  })

  test('an injected hash replaces the git tree hash', async () => {
    const made = project(IDLE, { monitor: { stallSeconds: 0.3 } })
    let taken = 0
    const { result } = await supervise(made, {
      hash: async () => {
        taken += 1
        return 'constant'
      },
    })
    assert.equal(result.killReason, 'stall')
    assert.ok(taken >= 2)
  })
})
