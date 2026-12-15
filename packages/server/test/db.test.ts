import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CORE_MIGRATIONS, type Migration, migrate, openDatabase } from '../src/db.ts'

// STEERING 00:10: "a small migration runner that lets each module register its own numbered migrations
// under its own name".

const ledger = (db: DatabaseSync) =>
  (
    db.prepare('SELECT module, version, name FROM schema_migrations ORDER BY module, version').all() as {
      module: string
      version: number
      name: string
    }[]
  ).map((row) => `${row.module} #${row.version} ${row.name}`)
const tables = (db: DatabaseSync) =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map(
    (row) => row.name,
  )
const columns = (db: DatabaseSync, table: string) =>
  (db.prepare(`PRAGMA table_info('${table}')`).all() as { name: string }[]).map((column) => column.name)

describe('the server database: each module brings its own tables up to date', () => {
  let dir: string
  let db: DatabaseSync
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-db-'))
    db = openDatabase(dir)
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('two modules number their migrations from 1 without colliding, and each migration runs once', () => {
    const queue: Migration[] = [{ version: 1, name: 'queue', sql: 'CREATE TABLE queue (id TEXT PRIMARY KEY);' }]
    const feedback: Migration[] = [
      { version: 1, name: 'feedback', sql: 'CREATE TABLE feedback (id TEXT PRIMARY KEY);' },
      { version: 2, name: 'feedback author', sql: 'ALTER TABLE feedback ADD COLUMN author TEXT;' },
    ]
    migrate(db, 'commands', queue)
    migrate(db, 'review', feedback)
    expect(tables(db)).toEqual(expect.arrayContaining(['queue', 'feedback', 'projects', 'prefs']))
    expect(ledger(db)).toEqual([
      'commands #1 queue',
      ...CORE_MIGRATIONS.map((migration) => `core #${migration.version} ${migration.name}`),
      'review #1 feedback',
      'review #2 feedback author',
    ])

    db.prepare("INSERT INTO queue (id) VALUES ('kept')").run()
    // A second start: nothing runs again (a second CREATE TABLE would throw), and data stays.
    migrate(db, 'commands', queue)
    migrate(db, 'review', feedback)
    expect(db.prepare('SELECT id FROM queue').all()).toEqual([{ id: 'kept' }])

    // A module adds a migration later: only the new one runs.
    migrate(db, 'commands', [
      ...queue,
      { version: 2, name: 'queue actor', sql: 'ALTER TABLE queue ADD COLUMN actor TEXT;' },
    ])
    expect(columns(db, 'queue')).toEqual(['id', 'actor'])
    expect(db.prepare('SELECT id FROM queue').all()).toEqual([{ id: 'kept' }])
  })

  it('a failing migration changes nothing, is not recorded, and stops the ones after it', () => {
    const broken: Migration[] = [
      { version: 1, name: 'first', sql: 'CREATE TABLE first (id TEXT);' },
      { version: 2, name: 'broken', sql: 'CREATE TABLE half (id TEXT); INSERT INTO nowhere VALUES (1);' },
      { version: 3, name: 'never', sql: 'CREATE TABLE never (id TEXT);' },
    ]
    expect(() => migrate(db, 'runs', broken)).toThrow(/nowhere/)
    expect(tables(db)).toContain('first')
    expect(tables(db)).not.toContain('half')
    expect(tables(db)).not.toContain('never')
    expect(ledger(db).filter((line) => line.startsWith('runs'))).toEqual(['runs #1 first'])
  })

  it('refuses a migration list that would silently skip a change', () => {
    migrate(db, 'runs', [{ version: 1, name: 'index', sql: 'CREATE TABLE run_index (id TEXT);' }])
    // The same number with other content: the change would never run on a database that has number 1.
    expect(() => migrate(db, 'runs', [{ version: 1, name: 'index with model', sql: 'SELECT 1;' }])).toThrow(
      /runs #1 ran as "index"/,
    )
    expect(() => migrate(db, 'history', [{ version: 2, name: 'gap', sql: 'SELECT 1;' }])).toThrow(/numbered 1, 2, 3/)
    expect(() => migrate(db, 'Not A Name', [])).toThrow(/not a module name/)
  })

  it('upgrades a database written before modules had their own numbering, keeping its projects', () => {
    db.close()
    rmSync(join(dir, 'ratchet-ui.sqlite'))
    // The first layout (commit baf3c2f): one global numbering, the registry and prefs tables at 1 and 2.
    const old = new DatabaseSync(join(dir, 'ratchet-ui.sqlite'))
    old.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
      ${CORE_MIGRATIONS[0]?.sql}
      ${CORE_MIGRATIONS[1]?.sql}
      INSERT INTO schema_migrations VALUES (1, 'registry', '2026-11-18T17:00:00.000Z'), (2, 'prefs', '2026-11-18T17:00:00.000Z');
      INSERT INTO projects (id, name, repo, state_dir, mode, added_at)
        VALUES ('demo-0badc0de', 'demo', '/srv/demo', '/srv/demo/.ratchet', 'operate', '2026-11-18T17:00:01.000Z');`)
    old.close()

    db = openDatabase(dir)
    expect(ledger(db)).toEqual(CORE_MIGRATIONS.map((migration) => `core #${migration.version} ${migration.name}`))
    expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 1').get()).toEqual({
      applied_at: '2026-11-18T17:00:00.000Z',
    })
    expect(db.prepare('SELECT id, mode, ratchet_cache_home, sessions_roots FROM projects').all()).toEqual([
      { id: 'demo-0badc0de', mode: 'operate', ratchet_cache_home: null, sessions_roots: null },
    ])
    expect(tables(db)).not.toContain('schema_migrations_v0')
  })
})
