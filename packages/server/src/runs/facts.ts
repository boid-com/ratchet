/**
 * Gather what the run index needs from one project, through its read-only file layer: configuration,
 * task records, the journal, the live activities, the scanned run directories and the DSH session logs
 * they join to. Incremental where it pays: the journal is followed by byte offset, and file contents are
 * cached by signature (`ContentCache`).
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  type Activity,
  ActivityFileSchema,
  type JournalEvent,
  JournalEventSchema,
  parseRecord,
  type Task,
  TaskSchema,
} from '@ratchet-ui/shared'
import type { ReadonlyFiles } from '../module.ts'
import { guidedInboxes, noteLiveTold, type WorkerInbox, workerInboxes } from '../ratchet/read/inbox.ts'
import type { RunFacts } from './build.ts'
import { readRunConfig } from './config.ts'
import { dshSessionLog } from './layout.ts'
import { frameBytes } from './parsers/zstd-frames.ts'
import { ContentCache, type FileInfo, ScanState, scanRuns } from './scan.ts'

/** The bytes of a session log read to find its model: the first request follows the brief, at about 75 KB. */
const SESSION_PREFIX_BYTES = 128 * 1024

/** A reader root that is a DSH session store itself (`…/sessions`, a fixture's `…/dsh-sessions`). */
const SESSION_STORE = /\/(?:dsh-)?sessions\/?$/

/** Journal event types the run index uses; the rest are skipped while reading. */
const JOURNAL_TYPES = new Set([
  'attempt.start',
  'attempt.end',
  'verify.result',
  'coach.result',
  'sizing.result',
  'testfix.result',
  'plan.result',
  'manager.result',
  'audit.result',
  'canary.result',
  'guidance.delivered',
  'task.told',
])

export interface ProjectPaths {
  id: string
  stateDir: string
}

export class RunFactsReader {
  private readonly files: ReadonlyFiles
  private readonly project: ProjectPaths
  private readonly scan = new ScanState()
  /** Session logs found for worker runs (by run directory), with their models: a log never moves. */
  private readonly sessionCache = new ContentCache()
  private readonly sessionPaths = new Map<string, string>()
  private readonly journal: JournalFollower
  private readonly isAlive: (pid: number) => boolean

  constructor(files: ReadonlyFiles, project: ProjectPaths, isAlive: (pid: number) => boolean = processExists) {
    this.files = files
    this.project = project
    this.journal = new JournalFollower(files, join(project.stateDir, 'journal'))
    this.isAlive = isAlive
  }

  /** `live(dir)`: directories of runs that may still be writing (see `scanRuns`). */
  async read(live: (dir: string) => boolean = () => false): Promise<RunFacts> {
    const { files } = this
    const stateDir = this.project.stateDir
    const [configText, journal, supervisor, tasks, candidates] = await Promise.all([
      files.readText(join(stateDir, 'config.json')),
      this.journal.read(),
      this.supervisor(),
      this.tasks(),
      scanRuns(files, stateDir, this.scan, live),
    ])
    const config = readRunConfig(parseJson(configText))
    const sessionLogs: RunFacts['sessionLogs'] = new Map()
    const findLog = async (candidate: (typeof candidates)[number]) => {
      if (candidate.role !== 'worker' || candidate.head?.source !== 'dsh-json') return
      const { sessionId, cwd } = candidate.head
      if (sessionId === null || cwd === null) return
      const known = this.sessionPaths.get(candidate.dir)
      // Session stores given to the reader explicitly (RULINGS 11: a fixture's `dsh-sessions/`), then each
      // DSH runner's `DSH_HOME/sessions` (RULINGS 15).
      const stores = new Set([
        ...files.roots.filter((root) => SESSION_STORE.test(root)),
        ...Object.values(config.runners)
          .map((runner) => runner.dshHome)
          .filter((home) => home !== null)
          .map((home) => join(home, 'sessions')),
      ])
      // Only stores the reader may read (a store that is not registered reads as "no log").
      const paths = (
        known !== undefined ? [known] : [...stores].map((store) => dshSessionLog(store, cwd, sessionId))
      ).filter((path) => files.roots.some((root) => path.startsWith(root.endsWith('/') ? root : `${root}/`)))
      for (const path of paths) {
        const stat = await files.stat(path)
        if (stat === null || !stat.isFile) continue
        const file: FileInfo = { path, size: stat.size, mtimeMs: stat.mtimeMs }
        const model = await this.sessionCache.getStable(file, 'model', async () =>
          sessionModel(await files.readRange(path, 0, SESSION_PREFIX_BYTES)),
        )
        sessionLogs.set(candidate.dir, { file, model })
        this.sessionPaths.set(candidate.dir, path)
        return
      }
    }
    // One log at a time: finding a run's model decompresses up to SESSION_PREFIX_BYTES of its session log, and a
    // long run has hundreds of logs; all at once held hundreds of megabytes (A7, on the platformer run).
    for (const candidate of candidates) await findLog(candidate)
    return {
      project: this.project.id,
      config,
      candidates,
      sessionLogs,
      tasks,
      journal,
      activities: supervisor.activities,
      supervisorAlive: supervisor.alive,
      guided: await this.guided(journal, supervisor.inboxes),
    }
  }

  /** The running workers' tries whose runner has given the worker a message `task tell` wrote to its inbox. */
  private async guided(journal: readonly JournalEvent[], inboxes: readonly WorkerInbox[]): Promise<RunFacts['guided']> {
    if (inboxes.length === 0) return []
    const told = new Map<string, Set<string>>()
    for (const event of journal) noteLiveTold(told, event)
    return (await guidedInboxes(this.files, inboxes, told)).map(({ taskId, attempt }) => ({ taskId, attempt }))
  }

  private async tasks(): Promise<Task[]> {
    const dir = join(this.project.stateDir, 'tasks')
    const names = ((await this.files.list(dir)) ?? []).filter((name) => name.endsWith('.json') && !name.startsWith('.'))
    const tasks = await Promise.all(
      names.map(async (name) => {
        const text = await this.files.readText(join(dir, name))
        return text === null ? null : parseRecord(TaskSchema, parseJson(text))
      }),
    )
    return tasks.filter((task): task is Task => task !== null)
  }

  /** Whether a live supervisor holds the project (`activity.json` of a running process), and its activities. */
  private async supervisor(): Promise<{ alive: boolean; activities: Activity[]; inboxes: WorkerInbox[] }> {
    const text = await this.files.readText(join(this.project.stateDir, 'activity.json'))
    if (text === null) return { alive: false, activities: [], inboxes: [] }
    const file = parseRecord(ActivityFileSchema, parseJson(text))
    const alive = file.pid > 0 && this.isAlive(file.pid)
    return { alive, activities: alive ? file.activities : [], inboxes: alive ? workerInboxes(text) : [] }
  }
}

/** The model of a DSH session, from the first request in its log. */
export function sessionModel(bytes: Buffer | null): string | null {
  if (bytes === null) return null
  // Frame by frame, stopping at the first request, searching the decoded bytes: a project has hundreds of logs,
  // so each is read as little as it takes. The request names its model at the start of its line; only when it
  // does not is that line parsed.
  for (const item of frameBytes(bytes)) {
    if (item.kind !== 'frame') continue
    const at = item.data.indexOf('"request/context"')
    if (at < 0) continue
    const near = /"model"\s*:\s*"([^"\\]{1,200})"/.exec(item.data.subarray(at, at + 1024).toString('utf8'))
    if (near?.[1]) return near[1]
    const lineEnd = item.data.indexOf(0x0a, at)
    const line = item.data.subarray(item.data.lastIndexOf(0x0a, at) + 1, lineEnd < 0 ? undefined : lineEnd)
    try {
      const record = JSON.parse(line.toString('utf8')) as { data?: { model?: unknown } }
      if (typeof record.data?.model === 'string') return record.data.model
    } catch {
      // A damaged line: keep looking.
    }
  }
  return null
}

/**
 * The journal, followed by byte offset: whole lines only; a file shorter than the offset means it was
 * rotated, and everything is read again (rotated files `journal.<n>.jsonl`, `.1` newest, come first).
 */
/** The journal as it grows: the current file read on from where it was, the rotated ones read once. */
export class JournalFollower {
  private readonly files: ReadonlyFiles
  private readonly dir: string
  private offset = 0
  /** The current file's inode when last read: a rotation replaces the file, maybe with a longer one. */
  private ino: number | null = null
  private started = false
  private events: JournalEvent[] = []

  constructor(files: ReadonlyFiles, dir: string) {
    this.files = files
    this.dir = dir
  }

  async read(): Promise<JournalEvent[]> {
    const current = join(this.dir, 'journal.jsonl')
    const stat = await this.files.stat(current)
    const size = stat?.size ?? 0
    const ino = stat?.ino ?? null
    if (!this.started || ino !== this.ino || size < this.offset) {
      this.started = true
      this.ino = ino
      this.offset = 0
      this.events = await this.rotated()
    }
    if (size > this.offset) {
      const bytes = await this.files.readRange(current, this.offset, size)
      if (bytes !== null) {
        const end = bytes.lastIndexOf(0x0a) + 1
        this.events.push(...parseLines(bytes.subarray(0, end).toString('utf8')))
        this.offset += end
      }
    }
    return this.events
  }

  private async rotated(): Promise<JournalEvent[]> {
    const names = ((await this.files.list(this.dir)) ?? [])
      .map((name) => /^journal\.(\d+)\.jsonl$/.exec(name))
      .filter((match): match is RegExpExecArray => match !== null)
      .sort((a, b) => Number(b[1]) - Number(a[1]))
    const events: JournalEvent[] = []
    for (const match of names) events.push(...parseLines((await this.files.readText(join(this.dir, match[0]))) ?? ''))
    return events
  }
}

function parseLines(text: string): JournalEvent[] {
  const events: JournalEvent[] = []
  for (const line of text.split('\n')) {
    if (line === '' || !JOURNAL_TYPES.has(/"type":"([^"]+)"/.exec(line)?.[1] ?? '')) continue
    const value = parseJson(line)
    if (value !== null) events.push(parseRecord(JournalEventSchema, value))
  }
  return events
}

function parseJson(text: string | null): unknown {
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** Whether a process exists, without signalling it (Linux `/proc`; elsewhere assume it does). */
function processExists(pid: number): boolean {
  if (!existsSync('/proc/self')) return true
  return existsSync(`/proc/${pid}`)
}
