/**
 * How long this server keeps history (F-FU2 item 3; the real run's history grows about 18 MB a day). One
 * server-wide setting, `keepDays` (default 30; null keeps everything), in the server's own preferences.
 *
 * What is forgotten, and what never is:
 * - Versions of records that ended more than `keepDays` ago: no moment since then needs them, so the board as
 *   of any moment in the last `keepDays` days is whole (REV-8), and history starts there (RULINGS 22: the
 *   page says where it starts).
 * - The mirrored journal and the samples (spend, activity, waits) before the same moment, but never what a
 *   "Since you last looked" summary can still ask for (REV-9): they are kept back to the oldest last look of
 *   anyone at the project, within the longest window a summary covers. Each series keeps its last sample
 *   before the cut, so a window starting there still knows the value it began with.
 * Rows of a removed project are forgotten the same way. SQLite reuses the freed pages, so the file stops
 * growing once a run has been watched for `keepDays` days.
 */
import type { DatabaseSync } from 'node:sqlite'
import type { HistoryStore } from './store.ts'

export const DEFAULT_KEEP_DAYS = 30
export const MAX_KEEP_DAYS = 3650
export const KEEP_DAYS_WORDS = 'Keep history for 1 to 3650 days, or keep everything.'
const KEY = 'historyKeepDays'
const DAY_MS = 86_400_000

/** The setting: whole days, or null to keep everything. */
export function keepDaysOf(db: DatabaseSync): number | null {
  const row = db.prepare('SELECT value FROM prefs WHERE key = ?').get(KEY) as { value: string } | undefined
  if (row === undefined) return DEFAULT_KEEP_DAYS
  if (row.value === 'all') return null
  const days = Number(row.value)
  return Number.isInteger(days) && days >= 1 && days <= MAX_KEEP_DAYS ? days : DEFAULT_KEEP_DAYS
}

export function setKeepDays(db: DatabaseSync, days: number | null): void {
  db.prepare('INSERT INTO prefs (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    KEY,
    days === null ? 'all' : String(days),
  )
}

/** One step of forgetting: versions that ended by `cutoffMs`; the journal and samples before `keepEventsFromMs`. */
export interface PruneStep {
  cutoffMs: number
  keepEventsFromMs: number
}

/**
 * What `keepDays` lets go of in one project's history at `nowMs`, as steps of at most a day each, oldest
 * first: a large cut (the setting made shorter, a removed project) then never holds the server's one thread
 * for long, as the caller yields between steps. `summaryWindowMs`: the longest window a "Since you last
 * looked" summary covers. Empty when everything is kept or nothing is old enough.
 */
export function pruneSteps(
  store: HistoryStore,
  projectId: string,
  nowMs: number,
  keepDays: number | null,
  summaryWindowMs: number,
): PruneStep[] {
  if (keepDays === null) return []
  const cutoff = nowMs - keepDays * DAY_MS
  const look = store.oldestLook(projectId)
  const keepEventsFrom = Math.min(cutoff, Math.max(look ?? nowMs, nowMs - summaryWindowMs))
  const oldest = Math.min(store.startsAt(projectId) ?? cutoff, store.firstEventMs(projectId) ?? cutoff)
  const steps: PruneStep[] = []
  for (let at = oldest + DAY_MS; at < cutoff; at += DAY_MS) {
    steps.push({ cutoffMs: at, keepEventsFromMs: Math.min(at, keepEventsFrom) })
  }
  steps.push({ cutoffMs: cutoff, keepEventsFromMs: keepEventsFrom })
  return steps
}

/** Forget at once what `keepDays` lets go of in one project's history (`pruneSteps`, without yielding). */
export function pruneProject(
  store: HistoryStore,
  projectId: string,
  nowMs: number,
  keepDays: number | null,
  summaryWindowMs: number,
): void {
  for (const step of pruneSteps(store, projectId, nowMs, keepDays, summaryWindowMs)) {
    store.prune(projectId, step.cutoffMs, step.keepEventsFromMs)
  }
}
