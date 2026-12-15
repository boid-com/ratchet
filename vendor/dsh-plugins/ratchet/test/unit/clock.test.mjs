import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import { createClock, createManualClock, monoNow, parseFakeNow, sleep, utcDay } from '../../src/clock.mjs'
import { RatchetError, exitCodeFor } from '../../src/errors.mjs'

const CLOCK_MODULE = new URL('../../src/clock.mjs', import.meta.url).href
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('without RATCHET_FAKE_NOW the wall clock is the system clock', () => {
  const clock = createClock({})
  const before = Date.now()
  const now = clock.now()
  const after = Date.now()
  assert.ok(now instanceof Date)
  assert.ok(now.getTime() >= before && now.getTime() <= after)
  assert.match(clock.iso(), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
})

test('an empty RATCHET_FAKE_NOW is the same as unset', () => {
  const clock = createClock({ RATCHET_FAKE_NOW: '' })
  assert.ok(Math.abs(clock.now().getTime() - Date.now()) < 1000)
})

test('RATCHET_FAKE_NOW sets the wall clock at process start', () => {
  const fake = Date.parse('2031-05-06T07:08:09.000Z')
  const clock = createClock({ RATCHET_FAKE_NOW: '2031-05-06T07:08:09.000Z' })
  const sinceStartBefore = performance.now()
  const now = clock.now().getTime()
  const sinceStartAfter = performance.now()
  // The fake instant is the time at process start, so "now" is that instant plus the process's age.
  assert.ok(now >= fake + Math.floor(sinceStartBefore), `now ${now} is before fake + age`)
  assert.ok(now <= fake + Math.ceil(sinceStartAfter), `now ${now} is after fake + age`)
  assert.ok(clock.iso().startsWith('2031-05-06T07:'), clock.iso())
})

test('the fake wall clock then advances in real time', async () => {
  const clock = createClock({ RATCHET_FAKE_NOW: '2031-05-06T07:08:09Z' })
  const first = clock.now().getTime()
  await pause(60)
  const second = clock.now().getTime()
  assert.ok(second - first >= 50, `advanced only ${second - first} ms`)
  assert.ok(second - first < 5000, `advanced ${second - first} ms`)
})

test('clocks created at different moments agree: the fake is anchored to process start, not to creation', async () => {
  const early = createClock({ RATCHET_FAKE_NOW: '2031-05-06T07:08:09Z' })
  await pause(40)
  const late = createClock({ RATCHET_FAKE_NOW: '2031-05-06T07:08:09Z' })
  const a = early.now().getTime()
  const b = late.now().getTime()
  assert.ok(Math.abs(a - b) <= 5, `clocks differ by ${Math.abs(a - b)} ms`)
})

test('RATCHET_FAKE_NOW does not affect the monotonic clock', async () => {
  const real = createClock({})
  const fake = createClock({ RATCHET_FAKE_NOW: '1999-01-01T00:00:00Z' })
  const a = real.mono()
  const b = fake.mono()
  assert.ok(Math.abs(a - b) < 50, 'both read the same monotonic clock')
  assert.ok(b < 1e9, 'monotonic time is elapsed process time, not a 1999 timestamp')
  const start = fake.mono()
  await pause(30)
  const elapsed = fake.mono() - start
  assert.ok(elapsed >= 25 && elapsed < 5000, `elapsed ${elapsed}`)
})

test('the monotonic clock never goes backwards and counts milliseconds', async () => {
  let last = monoNow()
  for (let i = 0; i < 1000; i += 1) {
    const next = monoNow()
    assert.ok(next >= last)
    last = next
  }
  const start = monoNow()
  await pause(50)
  const elapsed = monoNow() - start
  assert.ok(elapsed >= 45 && elapsed < 5000, `50 ms measured as ${elapsed}`)
  assert.equal(createClock({}).mono, monoNow)
})

test('a child process started with RATCHET_FAKE_NOW reports that instant at its start', () => {
  const script = `
    import { createClock } from ${JSON.stringify(CLOCK_MODULE)}
    const clock = createClock()
    console.log(JSON.stringify({ iso: clock.iso(), mono: clock.mono() }))
  `
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: { ...process.env, RATCHET_FAKE_NOW: '2040-02-29T12:00:00.000Z' },
  })
  assert.equal(run.status, 0, run.stderr)
  const { iso, mono } = JSON.parse(run.stdout)
  const offset = Date.parse(iso) - Date.parse('2040-02-29T12:00:00.000Z')
  assert.ok(offset >= 0 && offset < 10_000, `child clock is ${offset} ms after the fake instant`)
  assert.ok(Math.abs(offset - mono) < 50, 'the offset is the age of the process')
})

test('parseFakeNow reads ISO timestamps, treating a missing zone as UTC', () => {
  assert.equal(parseFakeNow('2026-11-14T10:20:30Z'), Date.UTC(2026, 10, 14, 10, 20, 30))
  assert.equal(parseFakeNow('2026-11-14T10:20:30.123Z'), Date.UTC(2026, 10, 14, 10, 20, 30, 123))
  assert.equal(parseFakeNow('2026-11-14T10:20:30.285Z'), Date.UTC(2026, 10, 14, 10, 20, 30, 285))
  assert.equal(parseFakeNow('2026-11-14T10:20:30.5Z'), Date.UTC(2026, 10, 14, 10, 20, 30, 500))
  assert.equal(parseFakeNow('2026-11-14T10:20:30.123456789Z'), Date.UTC(2026, 10, 14, 10, 20, 30, 123))
  assert.equal(parseFakeNow('2026-11-14T10:20Z'), Date.UTC(2026, 10, 14, 10, 20, 0))
  assert.equal(parseFakeNow('2026-11-14'), Date.UTC(2026, 10, 14))
  assert.equal(parseFakeNow('2026-11-14T10:20:30'), Date.UTC(2026, 10, 14, 10, 20, 30))
  assert.equal(parseFakeNow('2026-11-14T10:20:30+02:00'), Date.UTC(2026, 10, 14, 8, 20, 30))
  assert.equal(parseFakeNow('2026-11-14T10:20:30-0530'), Date.UTC(2026, 10, 14, 15, 50, 30))
  assert.equal(parseFakeNow('2026-11-14T10:20:30+01'), Date.UTC(2026, 10, 14, 9, 20, 30))
  assert.equal(parseFakeNow(' 2024-02-29T00:00:00Z '), Date.UTC(2024, 1, 29))
})

test('an invalid RATCHET_FAKE_NOW is a usage error, not a silently real clock', () => {
  const invalid = [
    'tomorrow', '2026', '2026-13-01T00:00:00Z', '2026-02-30T00:00:00Z', '2025-02-29', '2026-11-14T24:00:00Z',
    '2026-11-14T10:60:00Z', '2026-11-14T10:20:61Z', '14/11/2026', '2026-11-14 10:20:30', '1700000000000',
    '2026-11-14T10:20:30+25:00', '2026-11-14T10:20:30Zjunk',
  ]
  for (const value of invalid) {
    assert.throws(
      () => createClock({ RATCHET_FAKE_NOW: value }),
      (error) => error instanceof RatchetError && error.code === 'E_USAGE_FAKE_NOW' && exitCodeFor(error) === 3,
      `accepted ${JSON.stringify(value)}`,
    )
  }
  assert.throws(() => parseFakeNow(undefined), RatchetError)
})

test('utcDay is the UTC calendar date', () => {
  assert.equal(utcDay(new Date('2026-11-14T23:59:59.999Z')), '2026-11-14')
  assert.equal(utcDay(new Date('2026-11-15T00:00:00.000Z')), '2026-11-15')
  assert.equal(utcDay(new Date('2026-11-14T23:30:00-02:00')), '2026-11-15')
})

test('sleep waits, and ends early without rejecting when its signal aborts', async () => {
  const start = monoNow()
  await sleep(40)
  assert.ok(monoNow() - start >= 35)

  const controller = new AbortController()
  const begun = monoNow()
  setTimeout(() => controller.abort(), 20)
  await sleep(5000, { signal: controller.signal })
  assert.ok(monoNow() - begun < 2000)

  const aborted = new AbortController()
  aborted.abort()
  const again = monoNow()
  await sleep(5000, { signal: aborted.signal })
  assert.ok(monoNow() - again < 1000)
})

test('the manual clock moves only when told to', () => {
  const clock = createManualClock({ now: '2026-11-14T23:59:00Z', mono: 1000 })
  assert.equal(clock.iso(), '2026-11-14T23:59:00.000Z')
  assert.equal(clock.mono(), 1000)
  clock.advance(90_000)
  assert.equal(clock.iso(), '2026-11-15T00:00:30.000Z')
  assert.equal(clock.mono(), 91_000)
  assert.equal(utcDay(clock.now()), '2026-11-15')
  clock.setNow('2027-01-01T00:00:00Z')
  assert.equal(clock.iso(), '2027-01-01T00:00:00.000Z')
  assert.equal(clock.mono(), 91_000, 'setting the wall clock leaves elapsed time alone')
  assert.throws(() => clock.advance(-1), TypeError)
  assert.equal(createManualClock().iso(), '2026-01-01T00:00:00.000Z')
})
