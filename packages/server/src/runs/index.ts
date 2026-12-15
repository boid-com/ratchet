/**
 * The run index of one project (WP C2): every agent run with its join keys, rebuilt from disk on demand
 * and kept between calls. A refresh rescans only what can have changed (see `scanRuns`) and is shared by
 * concurrent callers.
 */
import type { AgentRun, RunList, RunQuery } from '@ratchet-ui/shared'
import type { ReadonlyFiles } from '../module.ts'
import { buildRuns, type RunsBuild } from './build.ts'
import { type ProjectPaths, RunFactsReader } from './facts.ts'

export interface RunIndexOptions {
  /** How old a build may be before a read refreshes it. */
  maxAgeMs?: number
  now?: () => number
  isAlive?: (pid: number) => boolean
}

export class RunIndex {
  private readonly reader: RunFactsReader
  private readonly maxAgeMs: number
  private readonly now: () => number
  private built: RunsBuild | null = null
  private builtAt = 0
  private pending: Promise<RunsBuild> | null = null
  private readonly listeners = new Set<(build: RunsBuild) => void>()

  constructor(files: ReadonlyFiles, project: ProjectPaths, options: RunIndexOptions = {}) {
    this.reader = new RunFactsReader(files, project, options.isAlive)
    this.maxAgeMs = options.maxAgeMs ?? 1000
    this.now = options.now ?? Date.now
  }

  /** Rebuild now (one rebuild at a time; callers during one share it). */
  refresh(): Promise<RunsBuild> {
    if (this.pending !== null) return this.pending
    this.pending = (async () => {
      try {
        const previous = this.built
        const live = new Set<string>()
        for (const run of previous?.runs ?? []) {
          if (run.status !== 'finished') live.add(previous?.dirs.get(run.id) ?? '')
        }
        const facts = await this.reader.read((dir) => live.has(dir))
        const build = buildRuns(facts)
        this.built = build
        this.builtAt = this.now()
        for (const listener of this.listeners) listener(build)
        return build
      } finally {
        this.pending = null
      }
    })()
    return this.pending
  }

  /** The current build, refreshed when it is older than `maxAgeMs`. */
  async current(): Promise<RunsBuild> {
    if (this.built !== null && this.now() - this.builtAt < this.maxAgeMs) return this.built
    return this.refresh()
  }

  async list(query: RunQuery = {}): Promise<RunList> {
    const build = await this.current()
    return { runs: build.runs.filter((run) => matches(run, query)), triesWithoutRun: build.triesWithoutRun }
  }

  async get(id: string): Promise<AgentRun | null> {
    return (await this.current()).runs.find((run) => run.id === id) ?? null
  }

  /** Called after every rebuild. Returns the unsubscribe function. */
  subscribe(listener: (build: RunsBuild) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

/** Whether a run passes every filter of a query (AGT-7). Times: the run overlaps `[from, to]`. */
export function matches(run: AgentRun, query: RunQuery): boolean {
  if (query.role && !query.role.includes(run.role)) return false
  if (query.task !== undefined && run.taskId !== query.task) return false
  if (query.runtime && (run.runtime === null || !query.runtime.includes(run.runtime))) return false
  if (query.status && !query.status.includes(run.status)) return false
  if (query.outcome && (run.outcome === null || !query.outcome.includes(run.outcome))) return false
  if (query.from !== undefined && run.endedAt !== null && Date.parse(run.endedAt) < Date.parse(query.from)) return false
  if (query.to !== undefined && run.startedAt !== null && Date.parse(run.startedAt) > Date.parse(query.to)) return false
  return true
}
