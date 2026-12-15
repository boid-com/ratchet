/**
 * The server's own database (ARCHITECTURE §8): `ratchet-ui.sqlite` in the data directory, WAL mode, one
 * writer (this process).
 *
 * Each module owns its tables and brings them up to date with `migrate(db, '<module>', migrations)`: its
 * migrations are numbered from 1, run once each, in order, each in a transaction, and are recorded under
 * the module's name, so two modules never collide on a number and a module can add a migration without
 * touching another's. The registry's and the preferences' tables are module `core`.
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export interface Migration {
  /** 1, 2, 3, … within the module; never renumbered once landed. */
  version: number
  name: string
  sql: string
}

/** Lane A's own tables (module `core`): the registry and the user's preferences. */
export const CORE_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'registry',
    sql: `CREATE TABLE projects (
      id            TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      repo          TEXT NOT NULL,
      state_dir     TEXT NOT NULL,
      work_root     TEXT,
      mode          TEXT NOT NULL CHECK (mode IN ('observe', 'operate')),
      ratchet_cli   TEXT,
      schedule_unit TEXT,
      added_at      TEXT NOT NULL
    );`,
  },
  {
    version: 2,
    name: 'prefs',
    sql: 'CREATE TABLE prefs (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
  },
  {
    version: 3,
    name: 'project process settings and session roots',
    sql: `ALTER TABLE projects ADD COLUMN ratchet_cache_home TEXT;
      ALTER TABLE projects ADD COLUMN ratchet_env TEXT;
      ALTER TABLE projects ADD COLUMN sessions_roots TEXT;`,
  },
]

const MODULE_NAME = /^[a-z][a-z0-9-]{0,40}$/

/** Open (or create) the database in `dataDir` and bring the core tables up to date. */
export function openDatabase(dataDir: string): DatabaseSync {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dataDir, 'ratchet-ui.sqlite'))
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 2000;')
  migrate(db, 'core', CORE_MIGRATIONS)
  return db
}

/** The bookkeeping table, upgraded from its first layout (one global numbering) when a database has that. */
function ensureLedger(db: DatabaseSync): void {
  const columns = (db.prepare("PRAGMA table_info('schema_migrations')").all() as { name: string }[]).map((c) => c.name)
  if (columns.length > 0 && !columns.includes('module')) {
    db.exec('BEGIN')
    try {
      db.exec(`ALTER TABLE schema_migrations RENAME TO schema_migrations_v0;
        CREATE TABLE schema_migrations (module TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, applied_at TEXT NOT NULL, PRIMARY KEY (module, version));
        INSERT INTO schema_migrations (module, version, name, applied_at) SELECT 'core', version, name, applied_at FROM schema_migrations_v0;
        DROP TABLE schema_migrations_v0;`)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return
  }
  db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (module TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, applied_at TEXT NOT NULL, PRIMARY KEY (module, version))',
  )
}

/**
 * Bring one module's tables up to date. Safe to call at every start: a migration that ran is skipped.
 * Throws when a migration that already ran now carries another name (a renumbered migration would silently
 * skip a change), or when one fails (its transaction is rolled back and later ones do not run).
 */
export function migrate(db: DatabaseSync, module: string, migrations: readonly Migration[]): void {
  if (!MODULE_NAME.test(module)) throw new Error(`not a module name: ${JSON.stringify(module)}`)
  const ordered = [...migrations].sort((a, b) => a.version - b.version)
  ordered.forEach((migration, i) => {
    if (migration.version !== i + 1)
      throw new Error(
        `migrations of ${module} must be numbered 1, 2, 3, …: found ${migration.version} at place ${i + 1}`,
      )
  })
  ensureLedger(db)
  const applied = new Map(
    (
      db.prepare('SELECT version, name FROM schema_migrations WHERE module = ?').all(module) as {
        version: number
        name: string
      }[]
    ).map((row) => [row.version, row.name]),
  )
  for (const migration of ordered) {
    const ran = applied.get(migration.version)
    if (ran !== undefined) {
      if (ran !== migration.name) {
        throw new Error(
          `migration ${module} #${migration.version} ran as "${ran}" and is now "${migration.name}": add a new number instead`,
        )
      }
      continue
    }
    db.exec('BEGIN')
    try {
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations (module, version, name, applied_at) VALUES (?, ?, ?, ?)').run(
        module,
        migration.version,
        migration.name,
        new Date().toISOString(),
      )
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}
