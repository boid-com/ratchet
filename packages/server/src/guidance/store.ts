/**
 * The `Guidance` rows (ARCHITECTURE §14): what this server keeps that Ratchet does not, namely who wrote a
 * message, the feedback item it came from, the check's result and the command that carried it. Its life
 * (stored, briefed, delivered, cleared) is Ratchet's and is copied here from the command's answer and the
 * journal as it happens (`service.ts`).
 */
import type { DatabaseSync } from 'node:sqlite'
import type { Guidance, GuidanceLint, GuidanceState, GuidanceTarget } from '@ratchet-ui/shared'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS guidance (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  id           TEXT NOT NULL UNIQUE,
  project_id   TEXT NOT NULL,
  target       TEXT NOT NULL,
  task_id      TEXT,
  text         TEXT NOT NULL,
  author       TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  state        TEXT NOT NULL,
  command_id   TEXT,
  ratchet_id   TEXT,
  live         INTEGER,
  attempt      INTEGER,
  delivered_at TEXT,
  feedback_id  TEXT,
  lint         TEXT NOT NULL,
  role_run     INTEGER,
  note         TEXT
);
CREATE INDEX IF NOT EXISTS guidance_by_task ON guidance (project_id, task_id, seq);
CREATE INDEX IF NOT EXISTS guidance_by_command ON guidance (command_id);
`

/** The fields that change as a message moves through its life. */
export type GuidanceChange = Partial<
  Pick<Guidance, 'state' | 'commandId' | 'ratchetId' | 'live' | 'attempt' | 'deliveredAt' | 'roleRun' | 'note'>
>

const COLUMNS: Record<keyof GuidanceChange, string> = {
  state: 'state',
  commandId: 'command_id',
  ratchetId: 'ratchet_id',
  live: 'live',
  attempt: 'attempt',
  deliveredAt: 'delivered_at',
  roleRun: 'role_run',
  note: 'note',
}

type Row = Record<string, string | number | null>

function toGuidance(row: Row): Guidance {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    target: JSON.parse(String(row.target)) as GuidanceTarget,
    text: String(row.text),
    author: String(row.author),
    createdAt: String(row.created_at),
    state: String(row.state) as GuidanceState,
    commandId: row.command_id === null ? null : String(row.command_id),
    ratchetId: row.ratchet_id === null ? null : String(row.ratchet_id),
    live: row.live === null ? null : row.live === 1,
    attempt: row.attempt === null ? null : Number(row.attempt),
    deliveredAt: row.delivered_at === null ? null : String(row.delivered_at),
    feedbackId: row.feedback_id === null ? null : String(row.feedback_id),
    lint: JSON.parse(String(row.lint)) as GuidanceLint,
    roleRun: row.role_run === null ? null : Number(row.role_run),
    note: row.note === null ? null : String(row.note),
  }
}

export class GuidanceStore {
  readonly #db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.#db = db
    db.exec(SCHEMA)
  }

  insert(guidance: Guidance): Guidance {
    this.#db
      .prepare(
        `INSERT INTO guidance (id, project_id, target, task_id, text, author, created_at, state, command_id, ratchet_id,
          live, attempt, delivered_at, feedback_id, lint, role_run, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        guidance.id,
        guidance.projectId,
        JSON.stringify(guidance.target),
        guidance.target.kind === 'task' ? guidance.target.taskId : null,
        guidance.text,
        guidance.author,
        guidance.createdAt,
        guidance.state,
        guidance.commandId,
        guidance.ratchetId,
        guidance.live === null ? null : guidance.live ? 1 : 0,
        guidance.attempt,
        guidance.deliveredAt,
        guidance.feedbackId,
        JSON.stringify(guidance.lint),
        guidance.roleRun,
        guidance.note,
      )
    return this.get(guidance.id) as Guidance
  }

  get(id: string): Guidance | null {
    const row = this.#db.prepare('SELECT * FROM guidance WHERE id = ?').get(id) as Row | undefined
    return row === undefined ? null : toGuidance(row)
  }

  byCommand(commandId: string): Guidance | null {
    const row = this.#db.prepare('SELECT * FROM guidance WHERE command_id = ?').get(commandId) as Row | undefined
    return row === undefined ? null : toGuidance(row)
  }

  /** The message Ratchet stored for a task as `ratchetId` (G1, G2, … are unique within a task). */
  byRatchetId(projectId: string, taskId: string, ratchetId: string): Guidance | null {
    const row = this.#db
      .prepare('SELECT * FROM guidance WHERE project_id = ? AND task_id = ? AND ratchet_id = ?')
      .get(projectId, taskId, ratchetId) as Row | undefined
    return row === undefined ? null : toGuidance(row)
  }

  /** A project's messages, oldest first: all of them, or those to one task, or those to the planner or manager. */
  list(projectId: string, target?: GuidanceTarget): Guidance[] {
    const rows =
      target === undefined
        ? this.#db.prepare('SELECT * FROM guidance WHERE project_id = ? ORDER BY seq').all(projectId)
        : target.kind === 'task'
          ? this.#db
              .prepare('SELECT * FROM guidance WHERE project_id = ? AND task_id = ? ORDER BY seq')
              .all(projectId, target.taskId)
          : this.#db
              .prepare('SELECT * FROM guidance WHERE project_id = ? AND target = ? ORDER BY seq')
              .all(projectId, JSON.stringify(target))
    return (rows as Row[]).map(toGuidance)
  }

  /** Projects with messages whose life can still change (waiting for their command or for an agent). */
  open(): Guidance[] {
    return (
      this.#db.prepare("SELECT * FROM guidance WHERE state IN ('queued', 'pending') ORDER BY seq").all() as Row[]
    ).map(toGuidance)
  }

  update(id: string, change: GuidanceChange): Guidance {
    const entries = Object.entries(change) as [keyof GuidanceChange, unknown][]
    if (entries.length > 0) {
      const sets = entries.map(([key]) => `${COLUMNS[key]} = ?`).join(', ')
      const values = entries.map(([, value]) =>
        value === null || value === undefined
          ? null
          : typeof value === 'boolean'
            ? value
              ? 1
              : 0
            : (value as string | number),
      )
      this.#db.prepare(`UPDATE guidance SET ${sets} WHERE id = ?`).run(...values, id)
    }
    const row = this.get(id)
    if (row === null) throw new Error(`no guidance ${id}`)
    return row
  }
}
