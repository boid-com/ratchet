/**
 * The projects this server knows (PRODUCT PRJ-1…3, PRJ-5): stored in the database, each opened as a live
 * project (read-only file layer, index, watcher). Adding checks the path is a Ratchet project this process can
 * read; a project is observe-only unless the caller chooses otherwise; removing forgets it and touches none of
 * its files.
 *
 * A project's record also says how its Ratchet processes are started (entry point, cache home, extra
 * environment: STEERING 00:10) and which agent session stores were named for it (RULINGS 11). Of the process
 * settings only the entry point's path is part of the `Project` a browser sees.
 */
import { existsSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  type AddProjectRequest,
  type PatchProjectRequest,
  type Project,
  ProjectSchema,
  type RatchetSettings,
} from '@ratchet-ui/shared'
import * as v from 'valibot'
import type { ProjectDirectory } from '../app.ts'
import { createProjectFiles } from '../fs/readonly.ts'
import type { AlertPrefs } from '../live/derive/alerts.ts'
import type { Schedule } from '../live/index.ts'
import type { ProcReader } from '../live/proc.ts'
import { type LiveProject, openLiveProject } from '../live/project.ts'
import type { ProcessSettings, ProjectContext } from '../module.ts'
import { cacheHome, projectId, STATE_DIR_NAME, workRootOf } from '../ratchet/paths.ts'
import { decodeJson } from '../ratchet/read/records.ts'
import { dshSessionRoots } from '../runs/config.ts'
import { readTickUnit, readTimerInterval, timerEnabled, UNIT_PREFIX } from './units.ts'

export type RegistryErrorCode = 'invalid' | 'not_found' | 'conflict' | 'observe_only'

export class RegistryError extends Error {
  readonly code: RegistryErrorCode
  constructor(code: RegistryErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

export interface RegistryOptions {
  db: DatabaseSync
  now?: () => Date
  /** systemd user directories where a project's schedule unit may be (to name it). */
  systemdDirs?: readonly string[]
  /** How often the schedule units are read again (a timer installed or changed while the server runs). */
  scheduleRefreshMs?: number
  /** Opens a project; tests inject one. */
  open?: (project: Project, roots: readonly string[], options: OpenOptions) => Promise<LiveProject>
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
  /** How the processes the projects' records name are judged (default: this machine's process table). */
  proc?: ProcReader
  /**
   * The server's `--observe-only`: every project is served observe-only whatever mode is stored (the stored
   * mode is kept for a server started without it), and none can be added or switched to operate.
   */
  observeOnly?: boolean
}

/** Why an observe-only server refuses to operate a project. */
export const OBSERVE_ONLY_SERVER = 'this server only watches its projects: it was started with --observe-only'

interface Row {
  id: string
  name: string
  repo: string
  state_dir: string
  work_root: string | null
  mode: string
  ratchet_cli: string | null
  schedule_unit: string | null
  added_at: string
  ratchet_cache_home: string | null
  /** JSON object of strings. */
  ratchet_env: string | null
  /** JSON list of paths. */
  sessions_roots: string | null
}

/** A project as stored: the record a browser may see, and the process settings it may not. */
interface Stored {
  project: Project
  settings: ProcessSettings
}

/** A stored JSON value, or null when the column is empty or damaged. */
function storedJson(text: string | null): unknown {
  const decoded = decodeJson(text ?? 'null')
  return decoded.ok ? decoded.value : null
}

function fromRow(row: Row): Stored {
  const roots = storedJson(row.sessions_roots)
  const sessionsRoots = Array.isArray(roots) ? roots.filter((root) => typeof root === 'string') : []
  const env = storedJson(row.ratchet_env)
  return {
    project: v.parse(ProjectSchema, {
      id: row.id,
      name: row.name,
      repo: row.repo,
      stateDir: row.state_dir,
      workRoot: row.work_root,
      mode: row.mode,
      ratchet: { cli: row.ratchet_cli, schedule: null },
      scheduleUnit: row.schedule_unit,
      ...(sessionsRoots.length > 0 ? { sessionsRoots } : {}),
      addedAt: row.added_at,
    }),
    settings: {
      entry: row.ratchet_cli,
      cacheHome: row.ratchet_cache_home,
      env:
        env !== null && typeof env === 'object' && !Array.isArray(env)
          ? Object.fromEntries(
              Object.entries(env).filter((pair): pair is [string, string] => typeof pair[1] === 'string'),
            )
          : {},
    },
  }
}

/** Ratchet works on a git repository; a directory without one (a fixture) can only be observed. */
function requireRepository(repo: string): void {
  if (!existsSync(join(repo, '.git'))) {
    throw new RegistryError('invalid', `not a git repository, so it can only be observed: ${repo}`)
  }
}

/** The stored process settings after a request named some of them; a field the request leaves out is kept. */
function settingsWith(current: ProcessSettings, input: RatchetSettings | undefined): ProcessSettings {
  if (input === undefined) return current
  const entry = input.entry === undefined ? current.entry : input.entry
  const cacheHome = input.cacheHome === undefined ? current.cacheHome : input.cacheHome
  if (entry !== null && entry !== current.entry) {
    if (!isAbsolute(entry)) throw new RegistryError('invalid', 'the Ratchet entry point path must be absolute')
    let isFile = false
    try {
      isFile = statSync(entry).isFile()
    } catch {
      // Reported below.
    }
    if (!isFile) throw new RegistryError('invalid', `not a file this server can read: ${entry}`)
  }
  if (cacheHome !== null && !isAbsolute(cacheHome)) {
    throw new RegistryError('invalid', 'the cache home path must be absolute')
  }
  return { entry, cacheHome, env: input.env === undefined ? current.env : { ...input.env } }
}

/** The directories a project's readers may read: state directory, work root, agent session stores. */
async function rootsOf(project: Project): Promise<string[]> {
  const files = await createProjectFiles([project.stateDir])
  const decoded = decodeJson((await files.read(join(project.stateDir, 'config.json'))) ?? '{}')
  const raw = decoded.ok ? decoded.value : {}
  return [
    ...new Set([
      project.stateDir,
      ...(project.workRoot === null ? [] : [project.workRoot]),
      ...(project.sessionsRoots ?? []),
      ...dshSessionRoots(raw),
    ]),
  ]
}

/** The work root a project's Ratchet uses (`paths.mjs` resolveWorkRoot). */
async function workRootFor(repo: string, stateDir: string, projectCacheHome: string | null): Promise<string> {
  const files = await createProjectFiles([stateDir])
  const decoded = decodeJson((await files.read(join(stateDir, 'config.json'))) ?? '{}')
  const configured =
    decoded.ok && decoded.value !== null && typeof decoded.value === 'object'
      ? (decoded.value as { worktreeRoot?: unknown }).worktreeRoot
      : null
  return workRootOf(repo, typeof configured === 'string' ? configured : null, projectCacheHome ?? cacheHome())
}

/** What the registry tells a project's index beyond its record. */
export interface OpenOptions {
  schedule: Schedule
  alertPrefs: () => AlertPrefs
}

export class Registry implements ProjectDirectory {
  readonly #db: DatabaseSync
  readonly #now: () => Date
  readonly #systemdDirs: readonly string[]
  readonly #open: (project: Project, roots: readonly string[], options: OpenOptions) => Promise<LiveProject>
  readonly #log: (level: 'info' | 'warn' | 'error', message: string) => void
  readonly #observeOnly: boolean
  readonly #entries = new Map<
    string,
    Stored & {
      live: LiveProject | null
      context: ProjectContext | null
      problem: string | null
      /** The schedule as the unit files said at the last reading. */
      schedule: Schedule
    }
  >()
  readonly #listeners = new Set<() => void>()
  #scheduleTimer: NodeJS.Timeout | null = null

  private constructor(options: RegistryOptions) {
    this.#db = options.db
    this.#now = options.now ?? (() => new Date())
    this.#systemdDirs = options.systemdDirs ?? []
    this.#open =
      options.open ??
      ((project, roots, open) =>
        openLiveProject(project, {
          extraRoots: roots.filter((root) => root !== project.stateDir),
          now: this.#now,
          ...(options.proc ? { proc: options.proc } : {}),
          ...open,
        }))
    this.#log = options.log ?? (() => {})
    this.#observeOnly = options.observeOnly ?? false
    if (this.#systemdDirs.length > 0) {
      this.#scheduleTimer = setInterval(() => this.refreshSchedules(), options.scheduleRefreshMs ?? 60_000)
      this.#scheduleTimer.unref()
    }
  }

  /**
   * Read every project's schedule unit again: one installed, removed or pointed at another release while the
   * server runs shows without a restart. Files only; `systemctl` is never run.
   */
  refreshSchedules(): void {
    let changed = false
    for (const entry of this.#entries.values()) {
      const schedule = this.#scheduleOf(entry.project.id, entry.project.scheduleUnit)
      const current = entry.project
      const before = entry.schedule
      if (
        schedule.unit === before.unit &&
        schedule.entry === before.entry &&
        schedule.intervalSec === before.intervalSec &&
        schedule.enabled === before.enabled
      )
        continue
      entry.schedule = schedule
      entry.project = {
        ...current,
        scheduleUnit: schedule.unit,
        ratchet: { ...current.ratchet, schedule: schedule.entry },
      }
      this.#db.prepare('UPDATE projects SET schedule_unit = ? WHERE id = ?').run(schedule.unit, current.id)
      entry.live?.index.setProject(entry.project)
      entry.live?.index.setSchedule(schedule)
      changed = true
    }
    if (changed) this.#changed()
  }

  /** Open every stored project. A project that cannot be opened now stays listed with its problem. */
  static async load(options: RegistryOptions): Promise<Registry> {
    const registry = new Registry(options)
    const rows = registry.#db.prepare('SELECT * FROM projects ORDER BY added_at, id').all() as unknown as Row[]
    for (const row of rows) await registry.#start(fromRow(row))
    return registry
  }

  get(id: string): ProjectContext | null {
    return this.#entries.get(id)?.context ?? null
  }

  list(): ProjectContext[] {
    return [...this.#entries.values()].flatMap((entry) => (entry.context === null ? [] : [entry.context]))
  }

  /** Every stored project, opened or not, with why it could not be opened. */
  stored(): { project: Project; problem: string | null }[] {
    return [...this.#entries.values()].map(({ project, problem }) => ({ project, problem }))
  }

  /** The user's alert preferences (stored in the database). */
  prefs(): AlertPrefs {
    const row = this.#db.prepare("SELECT value FROM prefs WHERE key = 'technicalAlerts'").get() as
      | { value: string }
      | undefined
    return { technical: row?.value === 'true' }
  }

  /** Change the alert preferences; every project re-derives its alerts at once. */
  async setPrefs(prefs: AlertPrefs): Promise<AlertPrefs> {
    this.#db
      .prepare(
        "INSERT INTO prefs (key, value) VALUES ('technicalAlerts', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(String(prefs.technical))
    await Promise.all([...this.#entries.values()].map((entry) => entry.live?.index.refresh(new Set())))
    return this.prefs()
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Add a project by path (PRJ-2). Without a mode it is observe-only (PRJ-3). */
  async add(input: AddProjectRequest): Promise<Project> {
    if (!isAbsolute(input.repo)) throw new RegistryError('invalid', 'the repository path must be absolute')
    let repo: string
    try {
      repo = realpathSync(input.repo)
      if (!statSync(repo).isDirectory()) throw new Error('not a directory')
    } catch {
      throw new RegistryError('invalid', `not a directory this server can read: ${input.repo}`)
    }
    const stateInput = input.stateDir ?? join(repo, STATE_DIR_NAME)
    if (!isAbsolute(stateInput)) throw new RegistryError('invalid', 'the state directory path must be absolute')
    let stateDir: string
    try {
      stateDir = realpathSync(stateInput)
      statSync(join(stateDir, 'config.json'))
    } catch {
      throw new RegistryError('invalid', `not a Ratchet project: ${join(stateInput, 'config.json')} cannot be read`)
    }
    const id = projectId(repo, stateDir)
    if (this.#entries.has(id)) throw new RegistryError('conflict', `the project is already registered as ${id}`)
    const mode = input.mode ?? 'observe'
    if (mode === 'operate' && this.#observeOnly) throw new RegistryError('observe_only', OBSERVE_ONLY_SERVER)
    if (mode === 'operate') requireRepository(repo)
    const sessionsRoots = [
      ...new Set(
        (input.sessionsRoots ?? []).map((root) => {
          try {
            if (!isAbsolute(root)) throw new Error('not absolute')
            const real = realpathSync(root)
            if (!statSync(real).isDirectory()) throw new Error('not a directory')
            return real
          } catch {
            throw new RegistryError('invalid', `not a directory this server can read (absolute path needed): ${root}`)
          }
        }),
      ),
    ]
    const settings = settingsWith({ entry: null, cacheHome: null, env: {} }, input.ratchet)
    const project: Project = {
      id,
      name: basename(repo),
      repo,
      stateDir,
      workRoot: await workRootFor(repo, stateDir, settings.cacheHome),
      mode,
      ratchet: { cli: settings.entry, schedule: null },
      scheduleUnit: this.#scheduleOf(id, null).unit,
      ...(sessionsRoots.length > 0 ? { sessionsRoots } : {}),
      addedAt: this.#now().toISOString(),
    }
    this.#db
      .prepare(
        `INSERT INTO projects (id, name, repo, state_dir, work_root, mode, ratchet_cli, schedule_unit, added_at,
           ratchet_cache_home, ratchet_env, sessions_roots) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        project.id,
        project.name,
        project.repo,
        project.stateDir,
        project.workRoot,
        project.mode,
        settings.entry,
        project.scheduleUnit,
        project.addedAt,
        settings.cacheHome,
        JSON.stringify(settings.env),
        JSON.stringify(sessionsRoots),
      )
    await this.#start({ project, settings })
    this.#log('info', `project added: ${id} (${project.mode})`)
    this.#changed()
    return this.#entries.get(id)?.project ?? project
  }

  /** Change a project's mode, name or process settings. */
  patch(id: string, patch: PatchProjectRequest): Project {
    const entry = this.#entries.get(id)
    if (entry === undefined) throw new RegistryError('not_found', `no project ${id}`)
    if (patch.mode === 'operate' && this.#observeOnly) throw new RegistryError('observe_only', OBSERVE_ONLY_SERVER)
    if (patch.mode === 'operate') requireRepository(entry.project.repo)
    const settings = settingsWith(entry.settings, patch.ratchet)
    const project: Project = {
      ...entry.project,
      ...(patch.mode ? { mode: patch.mode } : {}),
      ...(patch.name ? { name: patch.name } : {}),
      ratchet: { ...entry.project.ratchet, cli: settings.entry },
    }
    this.#db
      .prepare(
        // The stored mode changes only when asked: an observe-only server shows every project as observe.
        'UPDATE projects SET mode = COALESCE(?, mode), name = ?, ratchet_cli = ?, ratchet_cache_home = ?, ratchet_env = ? WHERE id = ?',
      )
      .run(patch.mode ?? null, project.name, settings.entry, settings.cacheHome, JSON.stringify(settings.env), id)
    entry.project = project
    entry.settings = settings
    entry.live?.index.setProject(project)
    this.#changed()
    return project
  }

  /** Forget a project (PRJ-5); none of its files is touched. */
  remove(id: string): boolean {
    const entry = this.#entries.get(id)
    if (entry === undefined) return false
    entry.live?.close()
    this.#entries.delete(id)
    this.#db.prepare('DELETE FROM projects WHERE id = ?').run(id)
    this.#log('info', `project removed: ${id}`)
    this.#changed()
    return true
  }

  close(): void {
    if (this.#scheduleTimer !== null) clearInterval(this.#scheduleTimer)
    for (const entry of this.#entries.values()) entry.live?.close()
    this.#entries.clear()
    this.#listeners.clear()
  }

  /**
   * The project's schedule as the unit files say now: the unit's name, the Ratchet entry point it runs and
   * the timer's interval. With no unit found the stored name is kept (a server told of no systemd directory
   * cannot know better).
   */
  #scheduleOf(
    id: string,
    stored: string | null,
  ): { unit: string | null; entry: string | null; intervalSec: number | null; enabled: boolean | null } {
    const name = `${UNIT_PREFIX}${id}.service`
    for (const dir of this.#systemdDirs) {
      const unit = readTickUnit(dir, name)
      if (unit !== null) {
        return {
          unit: name,
          entry: unit.entry,
          intervalSec: readTimerInterval(dir, id),
          enabled: timerEnabled(dir, id),
        }
      }
    }
    return { unit: this.#systemdDirs.length > 0 ? null : stored, entry: null, intervalSec: null, enabled: null }
  }

  async #start(stored: Stored): Promise<void> {
    const schedule = this.#scheduleOf(stored.project.id, stored.project.scheduleUnit)
    const entry = {
      project: {
        ...stored.project,
        ...(this.#observeOnly ? { mode: 'observe' } : {}),
        scheduleUnit: schedule.unit,
        ratchet: { cli: stored.settings.entry, schedule: schedule.entry },
      } as Project,
      settings: stored.settings,
      schedule: schedule as Schedule,
      live: null as LiveProject | null,
      context: null as ProjectContext | null,
      problem: null as string | null,
    }
    const { project } = entry
    this.#entries.set(project.id, entry)
    try {
      const live = await this.#open(project, await rootsOf(project), {
        schedule: {
          unit: schedule.unit,
          intervalSec: schedule.intervalSec,
          entry: schedule.entry,
          enabled: schedule.enabled,
        },
        alertPrefs: () => this.prefs(),
      })
      entry.live = live
      // The context reads the registry's current record, so a change of mode or settings applies at once.
      entry.context = {
        get project() {
          return entry.project
        },
        get mode() {
          return entry.project.mode
        },
        get ratchet() {
          return entry.settings
        },
        files: live.context.files,
        index: live.context.index,
      }
    } catch (error) {
      entry.problem = error instanceof Error ? error.message : String(error)
      this.#log('warn', `project ${project.id} could not be opened: ${entry.problem}`)
    }
  }

  #changed(): void {
    for (const listener of this.#listeners) listener()
  }
}
