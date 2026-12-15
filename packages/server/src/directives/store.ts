/**
 * Every version of the standing decisions and the lessons this server has seen (ARCHITECTURE §5.2
 * `DirectiveVersion`, §8; PRODUCT DIR-2). The text is stored as the server read it (secrets already
 * replaced), so the database never holds more than the browser may see.
 */
import type { DatabaseSync } from 'node:sqlite'
import type { DirectiveKind, DirectiveVersion, VersionSource } from '@ratchet-ui/shared'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS directive_versions (
  project_id   TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('decisions', 'lessons')),
  n            INTEGER NOT NULL,
  at           TEXT NOT NULL,
  author       TEXT,
  source       TEXT NOT NULL,
  question_id  TEXT,
  chars        INTEGER NOT NULL,
  sha256       TEXT NOT NULL,
  journal_seq  INTEGER,
  text         TEXT NOT NULL,
  PRIMARY KEY (project_id, kind, n)
);
`

interface Row {
  project_id: string
  kind: DirectiveKind
  n: number
  at: string
  author: string | null
  source: VersionSource
  question_id: string | null
  chars: number
  sha256: string
  journal_seq: number | null
  text: string
}

const toVersion = (row: Row): DirectiveVersion => ({
  kind: row.kind,
  n: row.n,
  at: row.at,
  author: row.author,
  source: row.source,
  questionId: row.question_id,
  chars: row.chars,
  sha256: row.sha256,
  journalSeq: row.journal_seq,
})

export type NewVersion = Omit<DirectiveVersion, 'n'> & { text: string }

export class VersionStore {
  readonly #db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.#db = db
    db.exec(SCHEMA)
  }

  /** The newest version of a directive, or null before the first. */
  latest(projectId: string, kind: DirectiveKind): DirectiveVersion | null {
    const row = this.#db
      .prepare('SELECT * FROM directive_versions WHERE project_id = ? AND kind = ? ORDER BY n DESC LIMIT 1')
      .get(projectId, kind) as Row | undefined
    return row === undefined ? null : toVersion(row)
  }

  /** Every version, newest first. */
  list(projectId: string, kind: DirectiveKind): DirectiveVersion[] {
    const rows = this.#db
      .prepare('SELECT * FROM directive_versions WHERE project_id = ? AND kind = ? ORDER BY n DESC')
      .all(projectId, kind) as unknown as Row[]
    return rows.map(toVersion)
  }

  /** One version with its text, or null. */
  get(projectId: string, kind: DirectiveKind, n: number): { version: DirectiveVersion; text: string } | null {
    const row = this.#db
      .prepare('SELECT * FROM directive_versions WHERE project_id = ? AND kind = ? AND n = ?')
      .get(projectId, kind, n) as Row | undefined
    return row === undefined ? null : { version: toVersion(row), text: row.text }
  }

  /** Store the next version and return it. */
  add(projectId: string, kind: DirectiveKind, version: NewVersion): DirectiveVersion {
    const n = (this.latest(projectId, kind)?.n ?? 0) + 1
    this.#db
      .prepare(
        `INSERT INTO directive_versions
           (project_id, kind, n, at, author, source, question_id, chars, sha256, journal_seq, text)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        projectId,
        kind,
        n,
        version.at,
        version.author,
        version.source,
        version.questionId,
        version.chars,
        version.sha256,
        version.journalSeq,
        version.text,
      )
    const { text: _text, ...facts } = version
    return { ...facts, kind, n }
  }
}
