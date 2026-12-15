import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { type HistoryRetention, HistoryRetentionSchema, type JournalEvent } from '@ratchet-ui/shared'
import * as v from 'valibot'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../../src/db.ts'
import { DEFAULT_KEEP_DAYS, keepDaysOf, pruneProject, pruneSteps, setKeepDays } from '../../src/history/retention.ts'
import { HistoryStore, type Sample, type VersionOp } from '../../src/history/store.ts'
import { copyFixture, startTestUi, type TestUi, WRITE } from '../support/ui.ts'

/**
 * F-FU2 item 3: history no longer grows without bound. What is older than the setting is forgotten, and what
 * REV-8 (the project as of any moment since then) and REV-9 (what happened since the owner last looked)
 * need is kept: proven by asking the same questions before and after pruning.
 */
const H = 3_600_000
const DAY = 24 * H
const NOW = Date.parse('2026-11-19T08:00:00.000Z')
const T0 = NOW - 40 * DAY
const P = 'live-00000000'
const SUMMARY_WINDOW = 31 * DAY
const KINDS = ['supervisor', 'task']

/** Forty days of a run: a heartbeat every hour, tasks that come, change and go, an event an hour, spend every 6 h. */
function forty(store: HistoryStore): void {
  store.startProject(P, T0)
  const ops: VersionOp[] = []
  const put = (kind: string, key: string, value: unknown, atMs: number) =>
    ops.push({ kind, key, json: value === null ? null : JSON.stringify(value), atMs, seq: 0 })
  put('task', 'T1', { id: 'T1', status: 'done' }, T0) // never changes: open since the start
  put('task', 'T2', { id: 'T2', status: 'ready' }, T0 + DAY)
  put('task', 'T2', null, T0 + 2 * DAY) // gone long ago
  for (let at = T0 + H; at < NOW; at += H) {
    put('supervisor', '', { tick: at }, at)
    if (at % DAY === T0 % DAY) put('task', 'T3', { id: 'T3', day: (at - T0) / DAY }, at)
  }
  ops.sort((a, b) => a.atMs - b.atMs)
  store.transaction(() => store.applyOps(P, ops, new Map()))
  const events: JournalEvent[] = []
  for (let n = 1, at = T0 + H / 2; at < NOW; at += H, n++) {
    events.push({
      seq: n,
      ts: new Date(at).toISOString(),
      type: n % 5 === 0 ? 'task.accept' : 'attempt.end',
      taskId: 'T3',
    })
  }
  store.transaction(() => store.appendEvents(P, events))
  const samples: Sample[] = []
  for (let n = 0, at = T0; at < NOW; at += 6 * H, n++) {
    const day = new Date(at).toISOString().slice(0, 10)
    samples.push({ series: 'budget', atMs: at, seq: 0, json: JSON.stringify({ day, calls: n % 4, usd: (n % 4) / 2 }) })
  }
  store.transaction(() => store.appendSamples(P, samples))
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A server database (with its preferences) holding forty days of history. */
function storeWithForty(): { db: DatabaseSync; store: HistoryStore } {
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-retention-'))
  dirs.push(dir)
  const db = openDatabase(dir)
  const store = new HistoryStore(db)
  forty(store)
  return { db, store }
}

/** What REV-8 answers: the records as of each hour from `fromMs` to now. */
function boards(store: HistoryStore, fromMs: number): string[] {
  const out: string[] = []
  for (let at = fromMs; at <= NOW; at += H) out.push(JSON.stringify(store.asOf(P, at, KINDS)))
  return out
}

/** What REV-9 reads for a summary since `lookMs`: the events and the spend samples (with the one before). */
function summaryInput(store: HistoryStore, lookMs: number) {
  const from = Math.max(lookMs, NOW - SUMMARY_WINDOW)
  return { events: store.eventsBetween(P, from, NOW), budget: store.samples(P, 'budget', from, NOW, true) }
}

describe('history retention', () => {
  it('keeps the board of every moment in the last N days and starts history there; forgets versions that ended before', () => {
    const { db, store } = storeWithForty()
    const cutoff = NOW - 7 * DAY
    const before = boards(store, cutoff)
    const versions = store.versionStats(P).count

    pruneProject(store, P, NOW, 7, SUMMARY_WINDOW)

    expect(boards(store, cutoff)).toEqual(before)
    expect(store.startsAt(P)).toBe(cutoff)
    // About 33 days of hourly heartbeats and T2 are gone; T1 (open since the start) is kept.
    expect(store.versionStats(P).count).toBeLessThan(versions - 33 * 24 + 10)
    expect(store.asOf(P, cutoff, ['task']).map((version) => version.key)).toEqual(['T1', 'T3'])
    db.close()
  })

  it('never cuts a summary since the last look: the journal and spend are kept back to it (within the summary window)', () => {
    const { db, store } = storeWithForty()
    // The owner last looked 20 days ago, before the 7-day cut.
    const look = NOW - 20 * DAY
    store.setLastLook('owner', P, look)
    const before = summaryInput(store, look)
    const events = store.journalStats(P).events

    pruneProject(store, P, NOW, 7, SUMMARY_WINDOW)

    expect(summaryInput(store, look)).toEqual(before)
    // What no summary can ask for is gone: the events of the 20 days before the look.
    expect(store.firstEventMs(P)).toBeGreaterThanOrEqual(look - H)
    expect(store.journalStats(P).events).toBeLessThan(events - 19 * 24)
    db.close()
  })

  it('a look older than the summary window keeps the window, not the look; a recent look keeps the N days', () => {
    const { db, store } = storeWithForty()
    store.setLastLook('owner', P, NOW - 39 * DAY)
    store.setLastLook('someone', P, NOW - 35 * DAY)
    pruneProject(store, P, NOW, 7, SUMMARY_WINDOW)
    expect(store.firstEventMs(P)).toBeGreaterThanOrEqual(NOW - SUMMARY_WINDOW)
    expect(store.firstEventMs(P)).toBeLessThan(NOW - SUMMARY_WINDOW + H)
    db.close()

    const recent = storeWithForty()
    recent.store.setLastLook('owner', P, NOW - 2 * DAY)
    pruneProject(recent.store, P, NOW, 7, SUMMARY_WINDOW)
    expect(recent.store.firstEventMs(P)).toBeGreaterThanOrEqual(NOW - 7 * DAY)
    // The spend series keeps its last sample before the cut, so a window there knows where it began.
    expect(recent.store.samples(P, 'budget', 0, NOW - 7 * DAY - 1).map((sample) => sample.atMs)).toEqual([
      NOW - 7 * DAY - 6 * H,
    ])
    recent.db.close()
  })

  it('cuts a long stretch a day at a time (the server yields between steps), ending where one cut would', () => {
    const { db, store } = storeWithForty()
    const steps = pruneSteps(store, P, NOW, 7, SUMMARY_WINDOW)
    expect(steps.length).toBe(33)
    for (const [i, step] of steps.entries()) {
      const previous = i === 0 ? T0 : (steps[i - 1]?.cutoffMs ?? T0)
      expect(step.cutoffMs - previous).toBeLessThanOrEqual(DAY)
      expect(step.keepEventsFromMs).toBeLessThanOrEqual(step.cutoffMs)
    }
    expect(steps.at(-1)).toEqual({ cutoffMs: NOW - 7 * DAY, keepEventsFromMs: NOW - 7 * DAY })
    const once = storeWithForty()
    pruneProject(once.store, P, NOW, 7, SUMMARY_WINDOW)
    for (const step of steps) store.prune(P, step.cutoffMs, step.keepEventsFromMs)
    expect(boards(store, T0)).toEqual(boards(once.store, T0))
    expect(store.journalStats(P)).toEqual(once.store.journalStats(P))
    // Nothing old enough: no step at all once it is done.
    expect(pruneSteps(store, P, NOW, 7, SUMMARY_WINDOW)).toEqual([
      { cutoffMs: NOW - 7 * DAY, keepEventsFromMs: NOW - 7 * DAY },
    ])
    expect(pruneSteps(store, P, NOW, null, SUMMARY_WINDOW)).toEqual([])
    db.close()
    once.db.close()
  })

  it('keeps everything when asked to; the setting defaults to 30 days and is kept', () => {
    const { db, store } = storeWithForty()
    const counts = [store.versionStats(P).count, store.journalStats(P).events]
    pruneProject(store, P, NOW, null, SUMMARY_WINDOW)
    expect([store.versionStats(P).count, store.journalStats(P).events]).toEqual(counts)
    expect(store.startsAt(P)).toBe(T0)

    expect(keepDaysOf(db)).toBe(DEFAULT_KEEP_DAYS)
    setKeepDays(db, 7)
    expect(keepDaysOf(db)).toBe(7)
    setKeepDays(db, null)
    expect(keepDaysOf(db)).toBeNull()
    db.close()
  })
})

describe('the retention setting on the server', () => {
  let test: TestUi | null = null
  const fixtures: { dispose(): void }[] = []
  afterEach(async () => {
    await test?.close()
    test = null
    for (const fixture of fixtures.splice(0)) fixture.dispose()
  })

  it('is read and changed through /api/history/retention, prunes at once, and refuses a bad value in words', async () => {
    test = await startTestUi()
    const fixture = copyFixture()
    fixtures.push(fixture)
    const added = await fetch(`${test.url}/api/projects`, {
      method: 'POST',
      headers: WRITE,
      body: JSON.stringify({ repo: fixture.repo, stateDir: fixture.stateDir }),
    })
    expect(added.status).toBe(201)
    const url = `${test.url}/api/history/retention`
    const read = async (response: Response): Promise<HistoryRetention> =>
      v.parse(HistoryRetentionSchema, await response.json())

    // The project's recorder starts on its own; then the setting lists it.
    await expect.poll(async () => (await read(await fetch(url))).projects.length).toBe(1)
    const first = await read(await fetch(url))
    expect(first).toMatchObject({ keepDays: 30, defaultDays: 30 })
    expect(first.prunedAt).not.toBeNull()
    expect(first.projects[0]?.startsAt).not.toBeNull()

    const put = (body: unknown) => fetch(url, { method: 'PUT', headers: WRITE, body: JSON.stringify(body) })
    const seven = await put({ keepDays: 7 })
    expect(seven.status).toBe(200)
    const changed = await read(seven)
    expect(changed.keepDays).toBe(7)
    expect(Date.parse(changed.prunedAt ?? '')).toBeGreaterThanOrEqual(Date.parse(first.prunedAt ?? ''))
    expect((await read(await fetch(url))).keepDays).toBe(7)

    for (const bad of [{ keepDays: 0 }, { keepDays: 3651 }, { keepDays: 1.5 }, {}, { keepDays: '7' }]) {
      const refused = await put(bad)
      expect(refused.status).toBe(400)
      expect(((await refused.json()) as { error: unknown }).error).toEqual({
        code: 'invalid',
        message: 'Keep history for 1 to 3650 days, or keep everything.',
      })
    }
    expect((await read(await put({ keepDays: null }))).keepDays).toBeNull()
    // A write needs the interface's header, as every other.
    const bare = await fetch(url, {
      method: 'PUT',
      body: JSON.stringify({ keepDays: 3 }),
      headers: { 'content-type': 'application/json' },
    })
    expect(bare.status).toBe(403)
  })
})
