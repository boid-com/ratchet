import { HOLD_KINDS, type Supervisor } from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import { emptyFacts } from '../src/live/derive/journal-facts.ts'
import { standingOf } from '../src/live/derive/standing.ts'
import { projectRatchet, ratchetLineOf, shellQuote } from '../src/ratchet/command-line.ts'
import { DEFAULT_CONFIG_FACTS } from '../src/ratchet/read/config.ts'

const NOW = new Date('2026-11-21T12:00:00.000Z')

function supervisor(holds: Supervisor['holds']): Supervisor {
  return {
    tick: 3,
    integration: null,
    halted: null,
    paused: null,
    holds,
    notices: [],
    budget: { day: null, calls: 0, usd: 0, maxCalls: null, maxUsd: null },
    lock: null,
    lastCycle: null,
    schedule: null,
    suite: null,
    manager: null,
    release: null,
    asOfSeq: 0,
  }
}

/** The standing of a run held by one hold of `holds.mjs`, as the live index derives it. */
function heldBy(kind: (typeof HOLD_KINDS)[number]) {
  const reason = kind === 'integration-checked-out' ? 'ratchet/integration is checked out in /work/mine' : kind
  const { standing } = standingOf({
    supervisor: supervisor([{ kind, reason, since: NOW.toISOString() }]),
    runState: { state: 'held', idleReason: 'held', since: NOW.toISOString(), detail: kind, agents: 0 },
    reasonNow: { reason: 'held', detail: kind },
    facts: emptyFacts(),
    config: DEFAULT_CONFIG_FACTS,
    questions: [],
    holdQuestions: new Map(),
    requests: [],
    state: null,
    tasks: [],
    suiteRunning: false,
    capabilities: ['goal.set'],
    ratchet: ['node', '/r/bin/ratchet.mjs', '--repo', '/repo'],
    repo: '/repo',
    stateDir: '/repo/.ratchet',
    now: NOW,
  })
  const [held] = standing ?? []
  if (held === undefined) throw new Error(`no standing for ${kind}`)
  return held
}

describe('RS-1: who must act, for each hold of holds.mjs (lane R, RS1-M2)', () => {
  it('a hold whose own question Ratchet opens waits for a person; only the reviewer’s queue ends by itself', () => {
    const who = Object.fromEntries(HOLD_KINDS.map((kind) => [kind, heldBy(kind).actor.who]))
    expect(who).toEqual({
      'review-queue': 'person',
      escalations: 'person',
      'no-progress': 'person',
      audit: 'person',
      'goal-met': 'person',
      verification: 'ratchet',
      baseline: 'person',
      infra: 'person',
      'integration-checked-out': 'person',
    })
  })

  it('infra and baseline: what a person repairs, and that Ratchet goes on by itself once it is repaired', () => {
    expect(heldBy('infra').remedy).toEqual([
      {
        action: 'doctor',
        command: ['node', '/r/bin/ratchet.mjs', '--repo', '/repo', 'doctor'],
        targets: [],
        note: 'resumes-by-itself',
      },
    ])
    expect(heldBy('baseline').remedy.map((step) => [step.action, step.note ?? null])).toEqual([
      ['fix-suite', 'resumes-by-itself'],
      ['sync', null],
    ])
  })
})

describe('RS-CMD: the project’s own Ratchet line', () => {
  const project = (
    state: string,
    cli: string | null = '/opt/ratchet/bin/ratchet.mjs',
    schedule: string | null = null,
  ) => ({
    repo: '/home/me/game',
    stateDir: state,
    mode: 'observe' as const,
    ratchet: { cli, schedule },
  })
  // Ruling 41: the line names the project's one Ratchet (`projectRatchet`).
  const lineOf = (record: ReturnType<typeof project>) => ratchetLineOf(record, projectRatchet(record, null).entry)

  it('names the release that runs the cycles, then --repo, and --state only when it is not the default', () => {
    expect(lineOf(project('/home/me/game/.ratchet'))).toEqual({
      argv: ['node', '/opt/ratchet/bin/ratchet.mjs', '--repo', '/home/me/game'],
      line: 'node /opt/ratchet/bin/ratchet.mjs --repo /home/me/game',
    })
    expect(lineOf(project('/srv/state', '/opt/cli/bin/ratchet.mjs', '/opt/tick/bin/ratchet.mjs'))?.argv).toEqual([
      'node',
      '/opt/tick/bin/ratchet.mjs',
      '--repo',
      '/home/me/game',
      '--state',
      '/srv/state',
    ])
    expect(lineOf(project('/home/me/game/.ratchet', null))).toBeNull()
  })

  it('quotes what a shell would split or expand', () => {
    expect(shellQuote('/plain/path-1.mjs')).toBe('/plain/path-1.mjs')
    expect(shellQuote('/a b/it’s')).toBe("'/a b/it’s'")
    expect(shellQuote("o'clock")).toBe(`'o'\\''clock'`)
    expect(shellQuote('$HOME')).toBe("'$HOME'")
  })
})
