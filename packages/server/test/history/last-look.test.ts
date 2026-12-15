import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../../src/db.ts'
import { setLastLook } from '../../src/history/last-look.ts'
import { HistoryStore } from '../../src/history/store.ts'

/** The demo tool's `--last-look` (orchestrator ruling 04:55): the owner's look set to a given moment. */
const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function lookOf(dataDir: string, user: string, projectId: string): number | null {
  const db = openDatabase(dataDir)
  try {
    return new HistoryStore(db).lastLook(user, projectId)
  } finally {
    db.close()
  }
}

describe('setting the last look for the demo', () => {
  it('sets exactly the moment given on every project named, also an earlier one than recorded', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ratchet-ui-last-look-'))
    made.push(dataDir)
    const night = Date.parse('2026-11-18T18:40:00Z')
    setLastLook(dataDir, 'owner', ['live', 'fixture'], Date.parse('2026-11-18T21:35:58Z'))
    setLastLook(dataDir, 'owner', ['live', 'fixture'], night)
    expect(lookOf(dataDir, 'owner', 'live')).toBe(night)
    expect(lookOf(dataDir, 'owner', 'fixture')).toBe(night)
    // Another user's look and another project are left alone.
    expect(lookOf(dataDir, 'someone', 'live')).toBeNull()
    expect(lookOf(dataDir, 'owner', 'other')).toBeNull()
  })

  it('refuses something that is not a moment', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ratchet-ui-last-look-'))
    made.push(dataDir)
    expect(() => setLastLook(dataDir, 'owner', ['live'], Number.NaN)).toThrow(/must be a moment/)
  })
})
