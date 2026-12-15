/**
 * The durable command queue's table (ARCHITECTURE §7.1, §8). A command is written here before anything
 * runs, so a server restart loses nothing (ACT-3). The same rows are the audit log of this interface
 * (ACT-2): actor, action, redacted parameters, times and result. The runnable parameters (`params`) are
 * kept only while the command may still run and are cleared when it finishes; what stays is the redacted
 * copy (`shown`).
 */
import type { DatabaseSync } from 'node:sqlite'
import type {
  ActionName,
  Command,
  CommandResult,
  CommandState,
  CommandTarget,
  LockClass,
  WaitingFor,
} from '@ratchet-ui/shared'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS commands (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  id           TEXT NOT NULL UNIQUE,
  project_id   TEXT NOT NULL,
  action       TEXT NOT NULL,
  params       TEXT,
  shown        TEXT NOT NULL,
  targets      TEXT NOT NULL,
  lock         TEXT NOT NULL,
  actor        TEXT NOT NULL,
  via          TEXT NOT NULL,
  seen         TEXT NOT NULL,
  state        TEXT NOT NULL,
  waiting_for  TEXT,
  argv         TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  started_at   TEXT,
  finished_at  TEXT,
  tries        INTEGER NOT NULL DEFAULT 0,
  pid          INTEGER,
  result       TEXT
);
CREATE INDEX IF NOT EXISTS commands_by_project ON commands (project_id, seq);
`

/** One stored command, as the queue works with it. */
export interface CommandRow {
  readonly seq: number
  readonly id: string
  readonly projectId: string
  readonly action: ActionName
  /** Parameters as issued; null once the command can no longer run. */
  readonly params: Record<string, unknown> | null
  /** Parameters as they may be shown (redacted). */
  readonly shown: Record<string, unknown>
  readonly targets: CommandTarget[]
  readonly lock: LockClass
  readonly actor: string
  readonly via: 'ui' | 'console'
  /** Revisions of the targets as the user saw them, keyed `<kind>:<id>` (NOW-3). */
  readonly seen: Record<string, string>
  readonly state: CommandState
  readonly waitingFor: WaitingFor | null
  readonly argv: string[]
  readonly createdAt: string
  readonly startedAt: string | null
  readonly finishedAt: string | null
  readonly tries: number
  /** The Ratchet child running for it now (or when the server last saw it), for recovery after a restart. */
  readonly pid: number | null
  readonly result: CommandResult | null
}

export type NewCommand = Pick<
  CommandRow,
  'id' | 'projectId' | 'action' | 'params' | 'shown' | 'targets' | 'lock' | 'actor' | 'via' | 'seen' | 'createdAt'
>

export type CommandChange = Partial<
  Pick<
    CommandRow,
    | 'params'
    | 'shown'
    | 'targets'
    | 'state'
    | 'waitingFor'
    | 'argv'
    | 'startedAt'
    | 'finishedAt'
    | 'tries'
    | 'pid'
    | 'result'
  >
>

type Column =
  | 'seq'
  | 'id'
  | 'project_id'
  | 'action'
  | 'params'
  | 'shown'
  | 'targets'
  | 'lock'
  | 'actor'
  | 'via'
  | 'seen'
  | 'state'
  | 'waiting_for'
  | 'argv'
  | 'created_at'
  | 'started_at'
  | 'finished_at'
  | 'tries'
  | 'pid'
  | 'result'
/** A row as `node:sqlite` returns it. */
type Row = { [K in Column]: string | number | null }

const json = (value: unknown): string => JSON.stringify(value)
const parse = <T>(text: string | number | null): T => (typeof text === 'string' ? (JSON.parse(text) as T) : (null as T))

const COLUMNS: Record<keyof CommandChange, string> = {
  params: 'params',
  shown: 'shown',
  targets: 'targets',
  state: 'state',
  waitingFor: 'waiting_for',
  argv: 'argv',
  startedAt: 'started_at',
  finishedAt: 'finished_at',
  tries: 'tries',
  pid: 'pid',
  result: 'result',
}
const JSON_FIELDS = new Set<keyof CommandChange>(['params', 'shown', 'targets', 'waitingFor', 'argv', 'result'])

function fromRow(row: Row): CommandRow {
  return {
    seq: Number(row.seq),
    id: String(row.id),
    projectId: String(row.project_id),
    action: String(row.action) as ActionName,
    params: parse(row.params),
    shown: parse(row.shown),
    targets: parse(row.targets),
    lock: String(row.lock) as LockClass,
    actor: String(row.actor),
    via: String(row.via) as 'ui' | 'console',
    seen: parse(row.seen),
    state: String(row.state) as CommandState,
    waitingFor: parse(row.waiting_for),
    argv: parse(row.argv),
    createdAt: String(row.created_at),
    startedAt: row.started_at === null ? null : String(row.started_at),
    finishedAt: row.finished_at === null ? null : String(row.finished_at),
    tries: Number(row.tries),
    pid: row.pid === null ? null : Number(row.pid),
    result: parse(row.result),
  }
}

export class CommandStore {
  readonly #db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.#db = db
    this.#db.exec(SCHEMA)
  }

  insert(command: NewCommand): CommandRow {
    this.#db
      .prepare(
        `INSERT INTO commands (id, project_id, action, params, shown, targets, lock, actor, via, seen, state, argv, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', '[]', ?)`,
      )
      .run(
        command.id,
        command.projectId,
        command.action,
        json(command.params),
        json(command.shown),
        json(command.targets),
        command.lock,
        command.actor,
        command.via,
        json(command.seen),
        command.createdAt,
      )
    return this.get(command.id) as CommandRow
  }

  update(id: string, change: CommandChange): CommandRow {
    const entries = Object.entries(change) as [keyof CommandChange, unknown][]
    if (entries.length > 0) {
      const sets = entries.map(([key]) => `${COLUMNS[key]} = ?`).join(', ')
      const values = entries.map(([key, value]) =>
        value === undefined || value === null ? null : JSON_FIELDS.has(key) ? json(value) : (value as string | number),
      )
      this.#db.prepare(`UPDATE commands SET ${sets} WHERE id = ?`).run(...values, id)
    }
    const row = this.get(id)
    if (row === null) throw new Error(`no command ${id}`)
    return row
  }

  get(id: string): CommandRow | null {
    const row = this.#db.prepare('SELECT * FROM commands WHERE id = ?').get(id) as Row | undefined
    return row === undefined ? null : fromRow(row)
  }

  /** Commands of a project that are still to run or running, oldest first. */
  pending(projectId: string): CommandRow[] {
    return (
      this.#db
        .prepare(
          `SELECT * FROM commands WHERE project_id = ? AND state IN ('queued', 'waiting-lock', 'running') ORDER BY seq`,
        )
        .all(projectId) as Row[]
    ).map(fromRow)
  }

  /** Projects that have commands still to run or running. */
  projectsWithPending(): string[] {
    return (
      this.#db
        .prepare(`SELECT DISTINCT project_id FROM commands WHERE state IN ('queued', 'waiting-lock', 'running')`)
        .all() as Row[]
    ).map((row) => String(row.project_id))
  }

  /** The newest commands of a project, newest first. */
  recent(projectId: string, limit: number): CommandRow[] {
    return (
      this.#db
        .prepare('SELECT * FROM commands WHERE project_id = ? ORDER BY seq DESC LIMIT ?')
        .all(projectId, limit) as Row[]
    ).map(fromRow)
  }
}

/** A stored command as it travels to the browser. `position` is its place among waiting lock-taking commands. */
export function toCommand(row: CommandRow, position: number | null): Command {
  return {
    id: row.id,
    projectId: row.projectId,
    action: row.action,
    params: row.shown,
    targets: row.targets,
    lock: row.lock,
    actor: row.actor,
    via: row.via,
    state: row.state,
    position,
    waitingFor: row.waitingFor,
    argv: row.argv,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    tries: row.tries,
    result: row.result,
  }
}
