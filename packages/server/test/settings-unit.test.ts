/** Settings, versions and observed distributions as pure functions (WP G2; SET-1…3, F27). */
import type { JournalEvent } from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import {
  cycleDurations,
  distribution,
  journalFrom,
  otherLimits,
  settingFields,
  stopsFor,
  tryDurations,
} from '../src/settings/fields.ts'
import {
  commitOf,
  cyclesLackNewOptions,
  releaseMismatches,
  releaseRefs,
  workerPluginPath,
} from '../src/settings/releases.ts'
import { runnerViews } from '../src/settings/runners.ts'

let seq = 0
const at = (minute: number) => new Date(Date.UTC(2026, 10, 19, 0, minute)).toISOString()
const event = (type: string, minute: number, fields: Record<string, unknown> = {}): JournalEvent => ({
  seq: ++seq,
  ts: at(minute),
  type,
  ...fields,
})

const DA327 = 'da327fb72a2adcbede8506535d95a68c99e79843'
const C44 = '44c7eba747296876e14c84e4330249b810bb0ad4'

describe('setting fields (WP G2.1, SET-1)', () => {
  it('reads values from the file, Ratchet’s defaults otherwise, and who changed each last', () => {
    seq = 0
    const events = [
      event('human.action', 1, { action: 'config', file: true }),
      event('tick.start', 2, { tick: 1 }),
      event('human.action', 3, { action: 'config', key: 'limits.attemptSeconds', by: 'lead', value: '‹redacted›' }),
      event('tick.start', 4, { tick: 2 }),
      event('human.action', 5, { action: 'config', key: 'parallel.max', by: 'ui:owner' }),
    ]
    const fields = settingFields({ limits: { attemptSeconds: 3600 }, parallel: { max: 2 } }, events)
    const by = Object.fromEntries(fields.map((f) => [f.key, f]))
    expect(by['limits.attemptSeconds']).toMatchObject({
      value: 3600,
      isDefault: false,
      pending: false,
      lastChange: { by: 'lead', fromFile: false, journalSeq: 3 },
    })
    // Changed after the newest cycle started: pending until a cycle reads it.
    expect(by['parallel.max']).toMatchObject({ value: 2, pending: true, lastChange: { by: 'ui:owner' } })
    // Never set: Ratchet's default; the whole-file change is its last change.
    expect(by['tick.maxSeconds']).toMatchObject({
      value: 3300,
      isDefault: true,
      lastChange: { fromFile: true, by: null },
    })
    expect(by['roles.worker']).toMatchObject({ value: [], isDefault: true })
    expect(fields.map((f) => f.key)[0]).toBe('limits.attemptSeconds')
  })

  it('a change with no cycle since is pending; one before every cycle is not', () => {
    seq = 0
    const change = event('human.action', 1, { action: 'config', key: 'plan.auto', by: 'x' })
    expect(settingFields({}, [change]).find((f) => f.key === 'plan.auto')?.pending).toBe(true)
    expect(
      settingFields({}, [change, event('tick.start', 2, { tick: 9 })]).find((f) => f.key === 'plan.auto')?.pending,
    ).toBe(false)
  })
})

describe('the options of FL-12 to FL-17 (RS-3)', () => {
  it('reads them with Ratchet’s defaults and marks each one the cycles’ release lacks', () => {
    const fields = settingFields({ limits: { onOutsideEdit: 'restore' }, notify: { stallMinutes: 45 } }, [], (c) =>
      c === 'plan.claims' || c === 'records.restore' ? c : null,
    )
    const by = Object.fromEntries(fields.map((f) => [f.key, f]))
    expect(by['limits.onOutsideEdit']).toMatchObject({ value: 'restore', isDefault: false, missing: 'records.restore' })
    expect(by['notify.stallMinutes']).toMatchObject({ value: 45, isDefault: false, missing: 'records.restore' })
    expect(by['goalClaims.mode']).toMatchObject({ value: 'off', isDefault: true, missing: 'plan.claims' })
    expect(by['plan.maxRefusedPlans']).toMatchObject({ value: 3, isDefault: true, missing: null })
    expect(by['limits.onCrashLoop']).toMatchObject({ value: 'halt', missing: null })
    expect(by['project.regression.onForeign']).toMatchObject({ value: 'hold', missing: null })
    expect(by['agentCommands.contain']).toMatchObject({ value: 'off', missing: null })
    expect(by['requirementLinks.mode']).toMatchObject({ value: 'off', missing: null })
    expect(by['notify.haltRepeatMinutes']).toMatchObject({ value: 30, missing: 'records.restore' })
    // An option every release has needs no capability: never marked.
    expect(by['limits.attemptSeconds']).toMatchObject({ missing: null })
    // The notification command is never a field: its text may hold a secret.
    expect(fields.map((f) => f.key)).not.toContain('notify.cmd')
  })

  it('the original release running the cycles lacks them; the vendored copy or an unknown release is not marked', () => {
    const original = `/home/operator/apps/ratchet-releases/${DA327}/ratchet/bin/ratchet.mjs`
    const vendored = '/repo/vendor/dsh-plugins/ratchet/bin/ratchet.mjs'
    const refs = (schedule: string | null, commands: string | null) =>
      releaseRefs({ schedule, commands, unused: null, vendored, overlay: null })
    // The schedule runs the cycles, whatever runs the commands.
    expect(cyclesLackNewOptions(refs(original, vendored))).toBe(true)
    expect(cyclesLackNewOptions(refs(vendored, original))).toBe(false)
    // No schedule: the commands' release runs the cycles someone starts.
    expect(cyclesLackNewOptions(refs(null, original))).toBe(true)
    expect(cyclesLackNewOptions(refs(null, vendored))).toBe(false)
    // A release whose commit cannot be told is checked when a change is sent, not marked here.
    expect(cyclesLackNewOptions(refs('/opt/ratchet/bin/ratchet.mjs', null))).toBe(false)
    expect(
      cyclesLackNewOptions(refs(`/home/operator/apps/ratchet-releases/${C44}/ratchet/bin/ratchet.mjs`, null)),
    ).toBe(false)
  })
})

describe('observed distributions (WP G2.4, F27)', () => {
  it('collects the worker’s time on each try and the length of each working cycle', () => {
    seq = 0
    const events = [
      event('tick.start', 0, { tick: 1 }),
      event('attempt.end', 6, { ms: 360_000 }),
      event('tick.end', 7, { tick: 1, attempts: 1 }),
      event('tick.start', 8, { tick: 2 }),
      event('tick.end', 8, { tick: 2, attempts: 0 }),
      event('attempt.end', 9, { ms: 'bad' }),
    ]
    expect(tryDurations(events)).toEqual([360])
    expect(cycleDurations(events)).toEqual([420])
  })

  it('summarises values against a limit with a histogram that reaches the limit', () => {
    const values = [60, 120, 180, 240, 300, 360, 420, 480, 540, 3600]
    const d = distribution('try', values, 2700)
    expect(d).toMatchObject({ what: 'try', count: 10, p50: 300, p90: 540, max: 3600, atLimit: 1 })
    expect(d?.edges).toHaveLength(13)
    expect(d?.edges.at(-1)).toBe(3600)
    expect(d?.counts.reduce((a, b) => a + b, 0)).toBe(10)
    expect(distribution('try', [], 100)).toBeNull()
  })
})

describe('limits shown but not changed (F27)', () => {
  it('reads them from the configuration and pairs the review limit with the reviews observed', () => {
    seq = 0
    const facts = {
      verification: { timeoutSec: 1200 },
      project: { regression: { timeoutSec: 1800 } },
      monitor: { stallSeconds: 2400, silenceSeconds: 3000 },
    } as unknown as Parameters<typeof otherLimits>[0]
    const limits = otherLimits(facts, [
      event('verify.result', 1, { ms: 300_000 }),
      event('verify.result', 2, { ms: 1_300_000 }),
    ])
    expect(limits.map((l) => [l.key, l.seconds, l.observed?.count ?? null, l.observed?.atLimit ?? null])).toEqual([
      ['verification.timeoutSec', 1200, 2, 1],
      ['project.regression.timeoutSec', 1800, null, null],
      ['monitor.stallSeconds', 2400, null, null],
      ['monitor.silenceSeconds', 3000, null, null],
    ])
    expect(limits.map((l) => l.timedSince)).toEqual([null, null, null, null])
  })

  it('SET-1 pairs the full suite’s limit with the runs this server timed, and says since when it timed them', () => {
    const facts = {
      verification: { timeoutSec: 1200 },
      project: { regression: { timeoutSec: 600 } },
      monitor: { stallSeconds: 2400, silenceSeconds: 3000 },
    } as unknown as Parameters<typeof otherLimits>[0]
    const since = '2026-11-18T17:20:00.000Z'
    const suiteOf = (seconds: number[]) =>
      otherLimits(facts, [], { seconds, since }).find((l) => l.key === 'project.regression.timeoutSec')
    expect(suiteOf([120, 300, 650])).toMatchObject({
      observed: { what: 'suite', count: 3, p50: 300, max: 650, atLimit: 1 },
      timedSince: since,
    })
    // None ended yet: no distribution, but the page can say since when it has watched.
    expect(suiteOf([])).toMatchObject({ observed: null, timedSince: since })
    // No history of the project: nothing timed, and nothing to say it was watched.
    expect(otherLimits(facts, []).find((l) => l.key === 'project.regression.timeoutSec')).toMatchObject({
      observed: null,
      timedSince: null,
    })
    // Only the suite's limit carries it.
    expect(otherLimits(facts, [], { seconds: [1], since }).filter((l) => l.timedSince !== null)).toHaveLength(1)
  })
})

describe('runners (WP G2.2, SET-2)', () => {
  it('lists runners with the roles that use them and environment names only', () => {
    const views = runnerViews({
      runners: {
        local: { preset: 'dsh', format: 'dsh-json', model: 'swift', frontier: false, env: { KEY: '‹redacted›' } },
        cloud: { preset: 'claude', model: 'sonnet', frontier: true, argv: ['claude', '-p'] },
      },
      roles: { worker: ['local'], verifier: 'cloud', planner: 'cloud', coach: null },
    })
    expect(views.map((v) => [v.name, v.usedBy, v.env])).toEqual([
      ['cloud', ['verifier', 'planner'], []],
      ['local', ['worker'], ['KEY']],
    ])
    expect(views[0]).toMatchObject({ frontier: true, argv: ['claude', '-p'], preset: 'claude' })
    expect(runnerViews(null)).toEqual([])
  })
})

describe('releases (WP G2.3, SET-3)', () => {
  const overlay = `plugins:\n    - id: ratchet-gate\n      name: "/home/operator/apps/ratchet-releases/${C44}/ratchet-gate/index.js"\n`
  const schedule = `/home/operator/apps/ratchet-releases/${DA327}/ratchet/bin/ratchet.mjs`
  const vendored = '/repo/vendor/dsh-plugins/ratchet/bin/ratchet.mjs'

  it('reads the commit from a release path and the worker plugin’s release from the overlay', () => {
    expect(commitOf(schedule)).toBe(DA327)
    expect(commitOf(vendored)).toBeNull()
    expect(workerPluginPath(overlay)).toBe(`/home/operator/apps/ratchet-releases/${C44}`)
    expect(workerPluginPath('no plugin here')).toBeNull()
  })

  it('flags the worker plugin, and a registered entry the schedule’s overrides (ruling 41 (4)), when they differ', () => {
    // Commands run with the schedule's release; the vendored copy registered for them is not used.
    const refs = releaseRefs({ schedule, commands: schedule, unused: vendored, vendored, overlay })
    expect(refs.map((r) => [r.role, r.commit, r.vendored])).toEqual([
      ['schedule', DA327, false],
      ['commands', DA327, false],
      ['registered', null, true],
      ['worker-plugin', C44, false],
    ])
    expect(releaseMismatches(refs)).toEqual(['registered', 'worker-plugin'])
  })

  it('recognizes the worker plugin in the same checkout and still flags a different checkout', () => {
    const refs = (root: string) =>
      releaseRefs({
        schedule: vendored,
        commands: vendored,
        unused: null,
        vendored,
        overlay: `      name: "${root}/vendor/dsh-plugins/ratchet-gate/index.js"`,
      })
    expect(releaseMismatches(refs('/repo'))).toEqual([])
    expect(releaseMismatches(refs('/other'))).toEqual(['worker-plugin'])
  })

  it('flags nothing when they agree, when there is no schedule, or a commit is unknown', () => {
    const same = `/home/operator/apps/ratchet-releases/${DA327}`
    const agree = releaseRefs({
      schedule,
      commands: `${same}/ratchet/bin/ratchet.mjs`,
      unused: null,
      vendored,
      overlay: `"${same}/ratchet-gate/x"`,
    })
    expect(releaseMismatches(agree)).toEqual([])
    expect(
      releaseMismatches(releaseRefs({ schedule: null, commands: vendored, unused: null, vendored, overlay })),
    ).toEqual([])
    expect(
      releaseMismatches(
        releaseRefs({ schedule: '/opt/ratchet/bin/ratchet.mjs', commands: null, unused: null, vendored, overlay }),
      ),
    ).toEqual([])
  })
})

describe('the part of the journal this page counts (lane R review, item 13)', () => {
  it('names the oldest entry held when the server holds only the newest part, nothing when it holds all', () => {
    const events = [{ seq: 1201, ts: '2026-11-16T03:00:00.000Z', type: 'tick.start' }] as JournalEvent[]
    expect(journalFrom(events, 1201)).toBe('2026-11-16T03:00:00.000Z')
    expect(journalFrom([{ seq: 1, ts: '2026-11-10T00:00:00.000Z', type: 'tick.start' }] as JournalEvent[], 1)).toBe(
      null,
    )
    expect(journalFrom([], null)).toBe(null)
  })
})

describe('the run monitor’s limits say what they stopped (lane R audit, SET-1)', () => {
  it('counts the tries stopped for stall or for silence, with the newest; none is a count of zero', () => {
    const kill = (seq: number, reason: string, taskId: string, attempt: number): JournalEvent =>
      ({ seq, ts: `2026-11-18T0${seq}:00:00.000Z`, type: 'attempt.kill', reason, taskId, attempt }) as JournalEvent
    const events = [kill(1, 'stall', 'T1', 1), kill(2, 'trespass', 'T2', 1), kill(3, 'stall', 'T3', 2)]
    expect(stopsFor(events, 'stall')).toEqual({
      count: 2,
      last: { taskId: 'T3', attempt: 2, at: '2026-11-18T03:00:00.000Z' },
    })
    expect(stopsFor(events, 'silence')).toEqual({ count: 0, last: null })
  })
})
