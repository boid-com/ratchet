/**
 * The history store's tables (ARCHITECTURE §8): versions of every recorded entity, the journal mirrored in
 * full, and where each project's history starts. Lives in the server's own database; never under a
 * project.
 *
 * A version is valid from `from_ms` until `to_ms` (null while it is the current one), so "as of a moment"
 * is one indexed query: the versions whose interval contains the moment. Bodies are deflated JSON: the
 * supervisor alone changes with every heartbeat of the lock, and compressed it costs a third.
 *
 * Samples are small facts kept in time order by series: the budget whenever it changes (Ratchet keeps
 * only today's), and every activity and lock wait when it ends (Ratchet keeps neither).
 */
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import type { JournalEvent } from '@ratchet-ui/shared'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS history_projects (
  project_id TEXT PRIMARY KEY,
  starts_ms  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS history_versions (
  id         INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL,
  kind       TEXT NOT NULL,
  key        TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  from_ms    INTEGER NOT NULL,
  to_ms      INTEGER,
  body       BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS history_versions_by_record ON history_versions (project_id, kind, key, from_ms);
CREATE INDEX IF NOT EXISTS history_versions_by_end ON history_versions (project_id, to_ms, from_ms);
CREATE TABLE IF NOT EXISTS history_journal (
  project_id TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  ts_ms      INTEGER,
  type       TEXT NOT NULL,
  task_id    TEXT,
  body       TEXT NOT NULL,
  PRIMARY KEY (project_id, seq)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS history_journal_by_time ON history_journal (project_id, ts_ms);
CREATE INDEX IF NOT EXISTS history_journal_by_type ON history_journal (project_id, type, ts_ms);
CREATE TABLE IF NOT EXISTS history_samples (
  project_id TEXT NOT NULL,
  series     TEXT NOT NULL,
  at_ms      INTEGER NOT NULL,
  seq        INTEGER NOT NULL,
  body       TEXT NOT NULL,
  PRIMARY KEY (project_id, series, at_ms, seq)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS history_watch (
  project_id TEXT NOT NULL,
  from_ms    INTEGER NOT NULL,
  to_ms      INTEGER NOT NULL,
  PRIMARY KEY (project_id, from_ms)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS history_last_look (
  user       TEXT NOT NULL,
  project_id TEXT NOT NULL,
  at_ms      INTEGER NOT NULL,
  PRIMARY KEY (user, project_id)
) WITHOUT ROWID;
`

/** One recorded change: a new value of a record, or its end (`json` null) at a moment. */
export interface VersionOp {
  kind: string
  key: string
  /** The record's JSON text; null when the record stopped existing. */
  json: string | null
  atMs: number
  seq: number
}

/** A stored version as the store returns it. */
export interface StoredVersion {
  kind: string
  key: string
  seq: number
  fromMs: number
  toMs: number | null
  value: unknown
}

/** One sample to store: a JSON fact of a series at a moment. */
export interface Sample {
  series: string
  atMs: number
  seq: number
  json: string
}

export interface StoredSample {
  atMs: number
  value: unknown
}

export interface JournalStats {
  firstSeq: number | null
  firstMs: number | null
  lastSeq: number | null
  lastMs: number | null
  events: number
}

const recordKey = (kind: string, key: string) => `${kind}\0${key}`
const pack = (json: string) => deflateRawSync(Buffer.from(json, 'utf8'))
const unpack = (body: Uint8Array): unknown => JSON.parse(inflateRawSync(body).toString('utf8'))
const timeOf = (iso: string): number | null => {
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

interface VersionRow {
  kind: string
  key: string
  seq: number
  from_ms: number
  to_ms: number | null
  body: Uint8Array
}

export class HistoryStore {
  readonly #db: DatabaseSync
  readonly #statements = new Map<string, StatementSync>()

  constructor(db: DatabaseSync) {
    this.#db = db
    db.exec(SCHEMA)
  }

  #sql(text: string): StatementSync {
    let statement = this.#statements.get(text)
    if (statement === undefined) {
      statement = this.#db.prepare(text)
      this.#statements.set(text, statement)
    }
    return statement
  }

  /** Run `work` in one transaction (one fsync for a whole batch). */
  transaction<T>(work: () => T): T {
    this.#db.exec('BEGIN')
    try {
      const result = work()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  /** Where the project's history starts; set at the first call and kept. */
  startProject(projectId: string, atMs: number): number {
    this.#sql('INSERT OR IGNORE INTO history_projects (project_id, starts_ms) VALUES (?, ?)').run(projectId, atMs)
    return this.startsAt(projectId) ?? atMs
  }

  /** Every project this store holds history of, removed ones included. */
  projectIds(): string[] {
    const rows = this.#sql('SELECT project_id FROM history_projects ORDER BY project_id').all() as {
      project_id: string
    }[]
    return rows.map((row) => row.project_id)
  }

  /** About how many bytes of history a project keeps (versions, journal and samples). */
  bytes(projectId: string): number {
    const row = this.#sql(
      `SELECT (SELECT coalesce(sum(length(body)), 0) FROM history_versions WHERE project_id = ?1)
            + (SELECT coalesce(sum(length(body)), 0) FROM history_journal WHERE project_id = ?1)
            + (SELECT coalesce(sum(length(body)), 0) FROM history_samples WHERE project_id = ?1) AS bytes`,
    ).get(projectId) as { bytes: number }
    return row.bytes
  }

  /**
   * Forget what lies before `cutoffMs` (`retention.ts`): versions that ended by then (none is valid at or
   * after it), so history starts there; and the journal and samples before `keepEventsFromMs` (at most
   * `cutoffMs`), each series keeping its last sample before that moment.
   */
  prune(projectId: string, cutoffMs: number, keepEventsFromMs: number): void {
    this.transaction(() => {
      this.#sql('DELETE FROM history_versions WHERE project_id = ? AND to_ms IS NOT NULL AND to_ms <= ?').run(
        projectId,
        cutoffMs,
      )
      this.#sql('UPDATE history_projects SET starts_ms = max(starts_ms, ?) WHERE project_id = ?').run(
        cutoffMs,
        projectId,
      )
      this.#sql('DELETE FROM history_watch WHERE project_id = ? AND to_ms < ?').run(projectId, cutoffMs)
      this.#sql('DELETE FROM history_journal WHERE project_id = ? AND ts_ms < ?').run(projectId, keepEventsFromMs)
      this.#sql(
        `DELETE FROM history_samples WHERE project_id = ?1 AND at_ms < ?2 AND at_ms < (
           SELECT max(s.at_ms) FROM history_samples s
            WHERE s.project_id = ?1 AND s.series = history_samples.series AND s.at_ms < ?2)`,
      ).run(projectId, keepEventsFromMs)
    })
  }

  startsAt(projectId: string): number | null {
    const row = this.#sql('SELECT starts_ms FROM history_projects WHERE project_id = ?').get(projectId) as
      | { starts_ms: number }
      | undefined
    return row?.starts_ms ?? null
  }

  /** The server began watching the project (a recorder started). */
  watchStart(projectId: string, fromMs: number): void {
    this.#sql('INSERT OR REPLACE INTO history_watch (project_id, from_ms, to_ms) VALUES (?, ?, ?)').run(
      projectId,
      fromMs,
      fromMs,
    )
  }

  /** The server was still watching at `toMs` (the period that began at `fromMs`). */
  watchSeen(projectId: string, fromMs: number, toMs: number): void {
    this.#sql('UPDATE history_watch SET to_ms = max(to_ms, ?) WHERE project_id = ? AND from_ms = ?').run(
      toMs,
      projectId,
      fromMs,
    )
  }

  /** The periods the server watched the project, oldest first (the newest `limit`). */
  watched(projectId: string, limit = 100): { fromMs: number; toMs: number }[] {
    const rows = this.#sql(
      'SELECT from_ms, to_ms FROM history_watch WHERE project_id = ? ORDER BY from_ms DESC LIMIT ?',
    ).all(projectId, limit) as { from_ms: number; to_ms: number }[]
    return rows.reverse().map((row) => ({ fromMs: row.from_ms, toMs: row.to_ms }))
  }

  /** The current (open) version of every record of a project: its row id and JSON text. */
  openVersions(projectId: string): Map<string, { id: number; json: string }> {
    const rows = this.#sql(
      'SELECT id, kind, key, body FROM history_versions WHERE project_id = ? AND to_ms IS NULL',
    ).all(projectId) as { id: number; kind: string; key: string; body: Uint8Array }[]
    return new Map(
      rows.map((row) => [
        recordKey(row.kind, row.key),
        { id: row.id, json: inflateRawSync(row.body).toString('utf8') },
      ]),
    )
  }

  /**
   * Apply changes in order. `open` maps each record to its open version's row id and is kept current; an
   * op whose JSON equals the open version's is skipped by the caller, not here.
   */
  applyOps(projectId: string, ops: readonly VersionOp[], open: Map<string, number>): void {
    const close = this.#sql('UPDATE history_versions SET to_ms = ? WHERE id = ?')
    const insert = this.#sql(
      'INSERT INTO history_versions (project_id, kind, key, seq, from_ms, to_ms, body) VALUES (?, ?, ?, ?, ?, NULL, ?)',
    )
    for (const op of ops) {
      const key = recordKey(op.kind, op.key)
      const previous = open.get(key)
      if (previous !== undefined) {
        close.run(op.atMs, previous)
        open.delete(key)
      }
      if (op.json === null) continue
      const result = insert.run(projectId, op.kind, op.key, op.seq, op.atMs, pack(op.json))
      open.set(key, Number(result.lastInsertRowid))
    }
  }

  /** Every record of the given kinds as it was at `atMs` (the versions whose interval contains it). */
  asOf(projectId: string, atMs: number, kinds: readonly string[]): StoredVersion[] {
    if (kinds.length === 0) return []
    const marks = kinds.map(() => '?').join(', ')
    const rows = this.#sql(
      `SELECT kind, key, seq, from_ms, to_ms, body FROM history_versions
        WHERE project_id = ? AND to_ms IS NULL AND from_ms <= ? AND kind IN (${marks})
       UNION ALL
       SELECT kind, key, seq, from_ms, to_ms, body FROM history_versions
        WHERE project_id = ? AND to_ms > ? AND from_ms <= ? AND kind IN (${marks})
       ORDER BY kind, key`,
    ).all(projectId, atMs, ...kinds, projectId, atMs, atMs, ...kinds) as unknown as VersionRow[]
    return rows.map(toStored)
  }

  /** One record as it was at `atMs`, or null when it did not exist then. */
  oneAsOf(projectId: string, kind: string, key: string, atMs: number): StoredVersion | null {
    const row = this.#sql(
      `SELECT kind, key, seq, from_ms, to_ms, body FROM history_versions
        WHERE project_id = ? AND kind = ? AND key = ? AND from_ms <= ? ORDER BY from_ms DESC, id DESC LIMIT 1`,
    ).get(projectId, kind, key, atMs) as VersionRow | undefined
    if (row === undefined || (row.to_ms !== null && row.to_ms <= atMs)) return null
    return toStored(row)
  }

  /**
   * The versions of one record valid at some moment of `[fromMs, toMs]`, oldest first, at most `limit`
   * (the newest ones when there are more); bodies only when asked for.
   */
  versions(
    projectId: string,
    kind: string,
    key: string,
    options: { withValues: boolean; fromMs?: number; toMs?: number; limit?: number },
  ): { versions: StoredVersion[]; more: boolean } {
    const limit = options.limit ?? 200
    // Without values the body is not read at all (an empty blob stands in for it).
    const rows = this.#sql(
      `SELECT kind, key, seq, from_ms, to_ms, ${options.withValues ? 'body' : "x'' AS body"} FROM history_versions
        WHERE project_id = ? AND kind = ? AND key = ? AND from_ms <= ? AND (to_ms IS NULL OR to_ms > ?)
        ORDER BY from_ms DESC, id DESC LIMIT ?`,
    ).all(
      projectId,
      kind,
      key,
      options.toMs ?? Number.MAX_SAFE_INTEGER,
      options.fromMs ?? Number.MIN_SAFE_INTEGER,
      limit + 1,
    ) as unknown as VersionRow[]
    return { versions: rows.slice(0, limit).reverse().map(toStored), more: rows.length > limit }
  }

  /** The newest moment a version was recorded, and how many versions there are and their bytes. */
  versionStats(projectId: string): { count: number; bytes: number; lastMs: number | null } {
    const row = this.#sql(
      `SELECT count(*) AS count, coalesce(sum(length(body)), 0) AS bytes, max(from_ms) AS last_ms
         FROM history_versions WHERE project_id = ?`,
    ).get(projectId) as { count: number; bytes: number; last_ms: number | null }
    return { count: row.count, bytes: row.bytes, lastMs: row.last_ms }
  }

  // -------------------------------------------------------------------------------------------------------
  // Samples and the last look

  /** Store samples; `seq` orders samples of one series taken in the same millisecond. */
  appendSamples(projectId: string, samples: readonly Sample[]): void {
    const insert = this.#sql(
      'INSERT OR REPLACE INTO history_samples (project_id, series, at_ms, seq, body) VALUES (?, ?, ?, ?, ?)',
    )
    for (const sample of samples) insert.run(projectId, sample.series, sample.atMs, sample.seq, sample.json)
  }

  /**
   * Samples of a series with `fromMs < at <= toMs`, oldest first, preceded by the last one at or before
   * `fromMs` when `withBefore` (the state at the window's start).
   */
  samples(projectId: string, series: string, fromMs: number, toMs: number, withBefore = false): StoredSample[] {
    const rows = this.#sql(
      `SELECT at_ms, body FROM history_samples WHERE project_id = ? AND series = ? AND at_ms > ? AND at_ms <= ?
        ORDER BY at_ms, seq`,
    ).all(projectId, series, fromMs, toMs) as { at_ms: number; body: string }[]
    const before = withBefore
      ? (this.#sql(
          `SELECT at_ms, body FROM history_samples WHERE project_id = ? AND series = ? AND at_ms <= ?
            ORDER BY at_ms DESC, seq DESC LIMIT 1`,
        ).get(projectId, series, fromMs) as { at_ms: number; body: string } | undefined)
      : undefined
    return [...(before === undefined ? [] : [before]), ...rows].map((row) => ({
      atMs: row.at_ms,
      value: JSON.parse(row.body) as unknown,
    }))
  }

  /** The newest sample of a series (its JSON text), or null. */
  lastSample(projectId: string, series: string): string | null {
    const row = this.#sql(
      'SELECT body FROM history_samples WHERE project_id = ? AND series = ? ORDER BY at_ms DESC, seq DESC LIMIT 1',
    ).get(projectId, series) as { body: string } | undefined
    return row?.body ?? null
  }

  lastLook(user: string, projectId: string): number | null {
    const row = this.#sql('SELECT at_ms FROM history_last_look WHERE user = ? AND project_id = ?').get(
      user,
      projectId,
    ) as { at_ms: number } | undefined
    return row?.at_ms ?? null
  }

  /** The oldest last look of anyone at a project: what a summary may still ask for starts there. */
  oldestLook(projectId: string): number | null {
    const row = this.#sql('SELECT min(at_ms) AS at_ms FROM history_last_look WHERE project_id = ?').get(projectId) as {
      at_ms: number | null
    }
    return row.at_ms
  }

  setLastLook(user: string, projectId: string, atMs: number): void {
    this.#sql('INSERT OR REPLACE INTO history_last_look (user, project_id, at_ms) VALUES (?, ?, ?)').run(
      user,
      projectId,
      atMs,
    )
  }

  // -------------------------------------------------------------------------------------------------------
  // The journal mirror

  /** Store events; one already stored (same `seq`) is left as it is. */
  appendEvents(projectId: string, events: readonly JournalEvent[]): void {
    const insert = this.#sql(
      'INSERT OR IGNORE INTO history_journal (project_id, seq, ts_ms, type, task_id, body) VALUES (?, ?, ?, ?, ?, ?)',
    )
    for (const event of events) {
      const taskId = typeof event.taskId === 'string' ? event.taskId : null
      insert.run(projectId, event.seq, timeOf(event.ts), event.type, taskId, JSON.stringify(event))
    }
  }

  /**
   * Whether an event belongs to another journal than the one mirrored: its `seq` is stored with another time
   * (or, when given, another type). A project whose state was made again at the same path starts its journal
   * over, reusing the old numbers.
   */
  isOtherJournal(projectId: string, event: { seq: number; ts: string; type?: string }): boolean {
    const row = this.#sql('SELECT ts_ms, type FROM history_journal WHERE project_id = ? AND seq = ?').get(
      projectId,
      event.seq,
    ) as { ts_ms: number | null; type: string } | undefined
    if (row === undefined) return false
    return row.ts_ms !== timeOf(event.ts) || (event.type !== undefined && row.type !== event.type)
  }

  /** Forget a project's mirrored journal (it started over); recorded views and samples are kept. */
  forgetJournal(projectId: string): void {
    this.#sql('DELETE FROM history_journal WHERE project_id = ?').run(projectId)
  }

  /** The time of the first mirrored event (cheap: the first row by `seq`), or null. */
  firstEventMs(projectId: string): number | null {
    const row = this.#sql('SELECT ts_ms FROM history_journal WHERE project_id = ? ORDER BY seq LIMIT 1').get(
      projectId,
    ) as { ts_ms: number | null } | undefined
    return row?.ts_ms ?? null
  }

  lastSeq(projectId: string): number | null {
    const row = this.#sql('SELECT max(seq) AS seq FROM history_journal WHERE project_id = ?').get(projectId) as {
      seq: number | null
    }
    return row.seq
  }

  journalStats(projectId: string): JournalStats & { bytes: number } {
    const row = this.#sql(
      `SELECT min(seq) AS first_seq, max(seq) AS last_seq, count(*) AS events,
              coalesce(sum(length(body)), 0) AS bytes
         FROM history_journal WHERE project_id = ?`,
    ).get(projectId) as { first_seq: number | null; last_seq: number | null; events: number; bytes: number }
    const at = (seq: number | null) =>
      seq === null
        ? null
        : ((
            this.#sql('SELECT ts_ms FROM history_journal WHERE project_id = ? AND seq = ?').get(projectId, seq) as
              | { ts_ms: number | null }
              | undefined
          )?.ts_ms ?? null)
    return {
      firstSeq: row.first_seq,
      firstMs: at(row.first_seq),
      lastSeq: row.last_seq,
      lastMs: at(row.last_seq),
      events: row.events,
      bytes: row.bytes,
    }
  }

  /** Events with `seq > after`, oldest first, at most `limit`, optionally of one type. */
  events(projectId: string, after: number, limit: number, type?: string): JournalEvent[] {
    const rows = (
      type === undefined
        ? this.#sql('SELECT body FROM history_journal WHERE project_id = ? AND seq > ? ORDER BY seq LIMIT ?').all(
            projectId,
            after,
            limit,
          )
        : this.#sql(
            'SELECT body FROM history_journal WHERE project_id = ? AND type = ? AND seq > ? ORDER BY seq LIMIT ?',
          ).all(projectId, type, after, limit)
    ) as { body: string }[]
    return rows.map((row) => JSON.parse(row.body) as JournalEvent)
  }

  /** Events whose time lies in `[fromMs, toMs)`, oldest first, optionally only of some types. */
  eventsBetween(projectId: string, fromMs: number, toMs: number, types?: readonly string[]): JournalEvent[] {
    const filter = types === undefined || types.length === 0 ? '' : `AND type IN (${types.map(() => '?').join(', ')})`
    const rows = this.#sql(
      `SELECT body FROM history_journal WHERE project_id = ? AND ts_ms >= ? AND ts_ms < ? ${filter} ORDER BY seq`,
    ).all(projectId, fromMs, toMs, ...(types ?? [])) as { body: string }[]
    return rows.map((row) => JSON.parse(row.body) as JournalEvent)
  }
}

function toStored(row: VersionRow): StoredVersion {
  return {
    kind: row.kind,
    key: row.key,
    seq: row.seq,
    fromMs: row.from_ms,
    toMs: row.to_ms,
    value: row.body.length === 0 ? undefined : unpack(row.body),
  }
}
