/**
 * Operator-console conversations in the server's database (ARCHITECTURE §5.2 `ConsoleSession`,
 * `ConsoleMessage`, §8): they outlive the agent process and the server (WP G3.3). A message is stored whole
 * as JSON; only a proposal's state ever changes after it is written.
 */
import type { DatabaseSync } from 'node:sqlite'
import type { ConsoleMessage, ConsoleModel, ConsoleSession, ConsoleState } from '@ratchet-ui/shared'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS console_sessions (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL,
  title       TEXT NOT NULL,
  model       TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  state       TEXT NOT NULL,
  problem     TEXT,
  agent_id    TEXT NOT NULL,
  agent_used  INTEGER NOT NULL DEFAULT 0,
  secret      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS console_sessions_by_project ON console_sessions (project_id, updated_at);
CREATE TABLE IF NOT EXISTS console_messages (
  session_id  TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  id          TEXT NOT NULL UNIQUE,
  body        TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
);
`

interface SessionRow {
  id: string
  project_id: string
  title: string
  model: ConsoleModel
  created_at: string
  updated_at: string
  state: ConsoleState
  problem: string | null
  agent_id: string
  agent_used: number
  secret: string
}

/** A session with what only the server knows: Claude Code's session id and the MCP secret. */
export interface StoredSession {
  session: ConsoleSession
  /** Claude Code's session id (`--session-id`, then `--resume`). */
  agentId: string
  /** Whether an agent was ever started with `agentId` (so the next start resumes it). */
  agentUsed: boolean
  /** The secret in the session's MCP endpoint path. */
  secret: string
}

const toStored = (row: SessionRow): StoredSession => ({
  session: {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    model: row.model,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    state: row.state,
    problem: row.problem,
  },
  agentId: row.agent_id,
  agentUsed: row.agent_used === 1,
  secret: row.secret,
})

export class ConsoleStore {
  readonly #db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.#db = db
    db.exec(SCHEMA)
  }

  create(stored: StoredSession): void {
    const s = stored.session
    this.#db
      .prepare(
        `INSERT INTO console_sessions
           (id, project_id, title, model, created_at, updated_at, state, problem, agent_id, agent_used, secret)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        s.id,
        s.projectId,
        s.title,
        s.model,
        s.createdAt,
        s.updatedAt,
        s.state,
        s.problem,
        stored.agentId,
        0,
        stored.secret,
      )
  }

  get(id: string): StoredSession | null {
    const row = this.#db.prepare('SELECT * FROM console_sessions WHERE id = ?').get(id) as SessionRow | undefined
    return row === undefined ? null : toStored(row)
  }

  bySecret(secret: string): StoredSession | null {
    const row = this.#db.prepare('SELECT * FROM console_sessions WHERE secret = ?').get(secret) as
      | SessionRow
      | undefined
    return row === undefined ? null : toStored(row)
  }

  /** A project's sessions, newest first. */
  list(projectId: string, limit = 50): ConsoleSession[] {
    const rows = this.#db
      .prepare('SELECT * FROM console_sessions WHERE project_id = ? ORDER BY updated_at DESC LIMIT ?')
      .all(projectId, limit) as unknown as SessionRow[]
    return rows.map((row) => toStored(row).session)
  }

  /** Sessions whose agent was working when the server stopped. */
  thinking(): StoredSession[] {
    const rows = this.#db
      .prepare("SELECT * FROM console_sessions WHERE state = 'thinking'")
      .all() as unknown as SessionRow[]
    return rows.map(toStored)
  }

  update(
    id: string,
    change: { state?: ConsoleState; problem?: string | null; updatedAt: string; agentUsed?: boolean },
  ) {
    const current = this.get(id)
    if (current === null) throw new Error(`no console session ${id}`)
    const s = current.session
    this.#db
      .prepare('UPDATE console_sessions SET state = ?, problem = ?, updated_at = ?, agent_used = ? WHERE id = ?')
      .run(
        change.state ?? s.state,
        change.problem === undefined ? s.problem : change.problem,
        change.updatedAt,
        (change.agentUsed ?? current.agentUsed) ? 1 : 0,
        id,
      )
    return this.get(id) as StoredSession
  }

  /** Give a session a new Claude Code session id (its old one cannot be resumed). */
  renewAgent(id: string, agentId: string): void {
    this.#db.prepare('UPDATE console_sessions SET agent_id = ?, agent_used = 0 WHERE id = ?').run(agentId, id)
  }

  /** The next sequence number of a session's messages. */
  nextSeq(sessionId: string): number {
    const row = this.#db
      .prepare('SELECT MAX(seq) AS seq FROM console_messages WHERE session_id = ?')
      .get(sessionId) as { seq: number | null }
    return (row.seq ?? 0) + 1
  }

  addMessage(sessionId: string, message: ConsoleMessage): void {
    this.#db
      .prepare('INSERT INTO console_messages (session_id, seq, id, body) VALUES (?, ?, ?, ?)')
      .run(sessionId, message.seq, message.id, JSON.stringify(message))
  }

  replaceMessage(sessionId: string, message: ConsoleMessage): void {
    this.#db
      .prepare('UPDATE console_messages SET body = ? WHERE session_id = ? AND id = ?')
      .run(JSON.stringify(message), sessionId, message.id)
  }

  messages(sessionId: string): ConsoleMessage[] {
    const rows = this.#db
      .prepare('SELECT body FROM console_messages WHERE session_id = ? ORDER BY seq')
      .all(sessionId) as { body: string }[]
    return rows.map((row) => JSON.parse(row.body) as ConsoleMessage)
  }

  message(sessionId: string, id: string): ConsoleMessage | null {
    const row = this.#db
      .prepare('SELECT body FROM console_messages WHERE session_id = ? AND id = ?')
      .get(sessionId, id) as { body: string } | undefined
    return row === undefined ? null : (JSON.parse(row.body) as ConsoleMessage)
  }
}
