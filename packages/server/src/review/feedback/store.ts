/**
 * Feedback items in the server's database (ARCHITECTURE §5.2 `Feedback`, §8): what the person wrote, about
 * what, the route they confirmed and the command that carried it. An item is stored whole as JSON; it is
 * written when received and once more when routed. Its later life is read from Ratchet's records (`hops.ts`).
 * Without a database the items live in memory for the life of the server.
 */
import type { DatabaseSync } from 'node:sqlite'
import type { StoredFeedback } from './hops.ts'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS feedback (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  body        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS feedback_by_project ON feedback (project_id, created_at);
`

export interface FeedbackStore {
  add(item: StoredFeedback): void
  get(projectId: string, id: string): StoredFeedback | null
  /** Newest first. */
  list(projectId: string): StoredFeedback[]
  /** Record the route and command of an item not yet routed. False when it is unknown or already routed. */
  route(projectId: string, id: string, route: NonNullable<StoredFeedback['route']>, commandId: string): boolean
}

export function createFeedbackStore(db: DatabaseSync | null): FeedbackStore {
  if (db === null) return memoryStore()
  db.exec(SCHEMA)
  const insert = db.prepare('INSERT INTO feedback (id, project_id, created_at, body) VALUES (?, ?, ?, ?)')
  const one = db.prepare('SELECT body FROM feedback WHERE project_id = ? AND id = ?')
  const all = db.prepare('SELECT body FROM feedback WHERE project_id = ? ORDER BY created_at DESC, id DESC')
  const update = db.prepare('UPDATE feedback SET body = ? WHERE project_id = ? AND id = ?')
  const parse = (row: unknown) => JSON.parse((row as { body: string }).body) as StoredFeedback
  return {
    add(item) {
      insert.run(item.id, item.projectId, item.createdAt, JSON.stringify(item))
    },
    get(projectId, id) {
      const row = one.get(projectId, id)
      return row ? parse(row) : null
    },
    list(projectId) {
      return all.all(projectId).map(parse)
    },
    route(projectId, id, route, commandId) {
      const row = one.get(projectId, id)
      if (!row) return false
      const item = parse(row)
      if (item.commandId !== null) return false
      update.run(JSON.stringify({ ...item, route, commandId }), projectId, id)
      return true
    },
  }
}

function memoryStore(): FeedbackStore {
  const items = new Map<string, StoredFeedback>()
  const key = (projectId: string, id: string) => `${projectId}\n${id}`
  return {
    add: (item) => void items.set(key(item.projectId, item.id), item),
    get: (projectId, id) => items.get(key(projectId, id)) ?? null,
    list: (projectId) =>
      [...items.values()]
        .filter((i) => i.projectId === projectId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)),
    route(projectId, id, route, commandId) {
      const item = items.get(key(projectId, id))
      if (!item || item.commandId !== null) return false
      items.set(key(projectId, id), { ...item, route, commandId })
      return true
    },
  }
}
