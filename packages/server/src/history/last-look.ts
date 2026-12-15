/**
 * Set a user's last look at projects in a server's data directory, through the history store. For the demo
 * tool only (`npm run demo -- --last-look <ISO>`; orchestrator ruling, 19 Nov 04:55): after a night of
 * reviewing, the owner's first visit summarises the night from the moment given. Unlike
 * `PUT …/summary/last-look`, where a look only moves forward, this sets exactly the moment given.
 */
import { openDatabase } from '../db.ts'
import { HistoryStore } from './store.ts'

export function setLastLook(dataDir: string, user: string, projectIds: readonly string[], atMs: number): void {
  if (!Number.isFinite(atMs)) throw new Error('the last look must be a moment, like 2026-11-18T18:40:00Z')
  const db = openDatabase(dataDir)
  try {
    const store = new HistoryStore(db)
    store.transaction(() => {
      for (const id of projectIds) store.setLastLook(user, id, atMs)
    })
  } finally {
    db.close()
  }
}
