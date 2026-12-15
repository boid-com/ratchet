import { describe, expect, it } from 'vitest'
import { eventsUntil, runsAsOf } from '../../src/lib/live/past.svelte.ts'

/** Agents and a task's runs as of the moment shown (lane R pass 3, item 6). */
const run = (id: string, startedAt: string | null, endedAt: string | null) => ({
  id,
  startedAt,
  endedAt,
  status: endedAt === null ? 'running' : 'ended',
  ended: endedAt === null ? null : 'exit',
  outcome: endedAt === null ? null : 'accepted',
  killReason: null as string | null,
})

const RUNS = [
  run('before', '2026-11-19T01:00:00Z', '2026-11-19T01:30:00Z'),
  run('across', '2026-11-19T01:40:00Z', '2026-11-19T02:20:00Z'),
  run('after', '2026-11-19T02:10:00Z', '2026-11-19T02:15:00Z'),
  run('still', '2026-11-19T01:50:00Z', null),
  run('unknown start', null, '2026-11-19T01:20:00Z'),
]

describe('runs as of a moment', () => {
  it('in the present every run is shown as it is', () => {
    expect(runsAsOf(RUNS, null)).toEqual(RUNS)
  })

  it('a run that started later is left out; one that ended later is running then, with no outcome yet', () => {
    const past = runsAsOf(RUNS, '2026-11-19T02:00:00Z')
    expect(past.map((r) => r.id)).toEqual(['before', 'across', 'still'])
    expect(past[0]).toBe(RUNS[0])
    expect(past[1]).toMatchObject({ endedAt: null, status: 'running', ended: null, outcome: null, killReason: null })
    expect(past[2]).toBe(RUNS[3])
  })

  it('a run is shown ended at the very moment it ended, and present at the moment it started', () => {
    expect(runsAsOf(RUNS, '2026-11-19T01:30:00Z')[0]).toBe(RUNS[0])
    expect(runsAsOf(RUNS, '2026-11-19T02:10:00Z').map((r) => r.id)).toContain('after')
  })

  it('a run whose start is unknown cannot be placed in the past and is left out', () => {
    expect(runsAsOf(RUNS, '2026-11-19T03:00:00Z').map((r) => r.id)).not.toContain('unknown start')
  })

  it('an unreadable moment changes nothing', () => {
    expect(runsAsOf(RUNS, 'not a time')).toEqual(RUNS)
  })
})

/** A run's conversation as of the moment shown (lane R audit 04:44: the run page showed the present). */
describe('a conversation as of a moment', () => {
  const event = (id: string, ts: string | null, tsObserved: string | null = null) => ({ id, ts, tsObserved })
  const EVENTS = [
    event('start', '2026-11-19T01:40:00Z'),
    event('no time', null),
    event('observed', null, '2026-11-19T01:50:00Z'),
    event('later', '2026-11-19T02:10:00Z'),
    event('after that, no time', null),
  ]

  it('in the present every event is shown', () => {
    expect(eventsUntil(EVENTS, null)).toBe(EVENTS)
  })

  it('ends before the first event written after the moment; events without a time keep their place', () => {
    expect(eventsUntil(EVENTS, '2026-11-19T02:00:00Z').map((e) => e.id)).toEqual(['start', 'no time', 'observed'])
    expect(eventsUntil(EVENTS, '2026-11-19T01:45:00Z').map((e) => e.id)).toEqual(['start', 'no time'])
    expect(eventsUntil(EVENTS, '2026-11-19T01:00:00Z')).toEqual([])
  })
})
