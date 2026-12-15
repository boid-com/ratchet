/**
 * The live review state of one project: its work graph and timeline, rebuilt when something they are made
 * of changes and pushed to `review` topic subscribers as deltas (state changes) or snapshots (structure
 * changes). The graph is derived, never stored (ARCHITECTURE §5.3).
 *
 * The live index moves with every heartbeat, so a revision alone does not rebuild (P10): only a change of a
 * task, the project, the finished-work branch's tip or the runners at work, or a journal event the timeline
 * reads, marks the state stale. Stale state is rebuilt at once while someone is subscribed, and otherwise on
 * the next request. While subscribed it is also rebuilt every `pollMs`, for files that appear in registered
 * preview folders, which the index does not watch.
 */
import { join } from 'node:path'
import {
  type Change,
  DiscoveryRecordSchema,
  diffReview,
  parse,
  type ReviewChange,
  type ReviewSnapshot,
  type Timeline,
} from '@ratchet-ui/shared'
import type { ReadonlyGit } from '../git/readonly.ts'
import type { ProjectContext, TopicSink } from '../module.ts'
import { buildWorkGraph, type GraphInput, type GraphRequirement, type GraphTask, guidedRunning } from './graph.ts'
import { createHopReader, HOP_TYPES, type HopReader } from './hops.ts'
import type { PreviewIndex } from './previews/index.ts'
import {
  addChangeStats,
  buildTimeline,
  describeOutside,
  type SuiteSetup,
  type TimelineEvent,
  type TryRun,
} from './timeline.ts'

type Requirements = Record<string, Omit<GraphRequirement, 'id'>>
type Plan = NonNullable<GraphInput['discovery']>

/** Discovery's approved plan and the mission's requirements, re-read only when their files change. */
export function planReader(context: ProjectContext) {
  const stateDir = context.project.stateDir
  let discoveryStamp = ''
  let configStamp = ''
  let discovery: Plan | null = null
  let record: unknown = null
  let mission: Requirements | null = null
  let suite: SuiteSetup | null = null
  const stamp = async (path: string) => {
    const stat = await context.files.stat(path)
    return stat === null ? 'missing' : `${stat.size}:${stat.mtimeMs}:${stat.ino}`
  }
  return async (): Promise<{
    discovery: Plan | null
    record: unknown
    mission: Requirements | null
    suite: SuiteSetup | null
  }> => {
    const discoveryPath = join(stateDir, 'discovery.json')
    const nextDiscovery = await stamp(discoveryPath)
    if (nextDiscovery !== discoveryStamp) {
      discoveryStamp = nextDiscovery
      const text = await context.files.readText(discoveryPath)
      let raw: unknown = null
      try {
        raw = text === null ? null : JSON.parse(text)
      } catch {
        raw = null
      }
      record = raw
      discovery = raw === null ? null : (parse(DiscoveryRecordSchema, raw)?.approved ?? null)
    }
    const configPath = join(stateDir, 'config.json')
    const nextConfig = await stamp(configPath)
    if (nextConfig !== configStamp) {
      configStamp = nextConfig
      mission = null
      suite = null
      try {
        // Only `mission.requirements` and whether and when the full suite runs are taken from the
        // configuration; nothing else of it is kept.
        const text = await context.files.readText(configPath)
        const config =
          text === null
            ? null
            : (JSON.parse(text) as {
                mission?: { requirements?: unknown }
                project?: { regression?: { cmd?: unknown; schedule?: unknown } }
              })
        const regression = config?.project?.regression
        // Ratchet's defaults: no command, every attempt (`config.mjs`).
        suite = config
          ? {
              configured: typeof regression?.cmd === 'string' && regression.cmd.trim() !== '',
              schedule: regression?.schedule === 'batched' ? 'batched' : 'every-attempt',
            }
          : null
        const requirements = config?.mission?.requirements
        if (requirements !== null && typeof requirements === 'object') {
          const picked: Requirements = {}
          for (const [id, r] of Object.entries(requirements as Record<string, Record<string, unknown>>)) {
            picked[id] = {
              source: typeof r?.source === 'string' ? r.source : '',
              disposition: typeof r?.disposition === 'string' ? r.disposition : 'required',
              acceptance: Array.isArray(r?.acceptance)
                ? r.acceptance.filter((a): a is string => typeof a === 'string')
                : [],
            }
          }
          mission = picked
        }
      } catch {
        mission = null
      }
    }
    return { discovery, record, mission, suite }
  }
}

/** The suite step of each accepted try's gate receipt (written once, so cached once found). */
function tryRunReader(context: ProjectContext) {
  const cache = new Map<string, TryRun>()
  return async (events: readonly { type: string; [k: string]: unknown }[]): Promise<Map<string, TryRun>> => {
    const runs = new Map<string, TryRun>()
    for (const event of events) {
      if (event.type !== 'integrate.result') continue
      const { taskId, attempt } = event
      if (typeof taskId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(taskId)) continue
      if (typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 1) continue
      const key = `${taskId}/${attempt}`
      let run = cache.get(key)
      // Work replayed onto a newer tip was checked again there (`gate-replay.json`): that check is the one
      // on the version that joined.
      for (const name of ['gate-replay.json', 'gate.json']) {
        if (run) break
        const text = await context.files.readText(
          join(context.project.stateDir, 'evidence', taskId, String(attempt), name),
        )
        try {
          const receipt = text === null ? null : (JSON.parse(text) as Record<string, unknown>)
          const step = receipt?.regression as { state?: unknown } | null | undefined
          if (receipt && typeof step?.state === 'string') {
            run = {
              state: step.state,
              on: typeof receipt.candidate === 'string' ? receipt.candidate : null,
              at: typeof receipt.endedAt === 'string' ? receipt.endedAt : null,
            }
            cache.set(key, run)
          }
        } catch {
          // an unreadable receipt says nothing about the suite
        }
      }
      if (run) runs.set(key, run)
    }
    return runs
  }
}

export interface ProjectReview {
  /** The current snapshot, building it on first use. */
  snapshot(): Promise<ReviewSnapshot>
  /** Rebuild now and notify subscribers. */
  refresh(): Promise<void>
  /**
   * The timeline as it was at a moment (REV-8): built from the journal events up to it, so later moves, suite
   * results and take-backs are not in it. Previews are today's.
   */
  timelineAt(moment: number): Promise<Timeline>
  /** Add a topic subscriber: it gets a snapshot at once, then deltas. */
  subscribe(sink: TopicSink): () => void
  readonly rev: number
  close(): void
}

export interface ProjectReviewOptions {
  git: Pick<ReadonlyGit, 'text'> | null
  now: () => Date
  /** Debounce of rebuilds after index revisions, in milliseconds. */
  debounceMs?: number
  /** The project's previews; their counts go on the timeline's entries. */
  previews?: PreviewIndex | null
  /** While someone is subscribed, rebuild at least this often (new files in preview folders). */
  pollMs?: number
  /** A request rebuilds state older than this even when nothing marked it stale. */
  freshMs?: number
}

/** Journal events that change what the review shows, besides the timeline's own hops. */
const PLAN_EVENT = /^(discovery|config|goal|mission)\./

/** The parts of the live view the review is built from that the index changes do not name by entity. */
function inputsKey(context: ProjectContext): string {
  const view = context.index.view()
  const runners = view.activities
    .filter((a) => a.taskId && a.attempt !== null)
    .map((a) => `${a.taskId}/${a.attempt}:${a.runner ?? ''}`)
    .sort()
  return `${view.supervisor.integration ?? ''}|${runners.join(',')}|${[...guidedRunning(view.tasks)].sort().join(',')}`
}

/** Whether an index revision can change the graph, the timeline or the previews. */
export function touchesReview(changes: readonly Pick<Change, 'entity'>[], keyBefore: string, keyNow: string): boolean {
  return keyBefore !== keyNow || changes.some((c) => c.entity === 'task' || c.entity === 'project')
}

export function createProjectReview(context: ProjectContext, options: ProjectReviewOptions): ProjectReview {
  const readPlan = planReader(context)
  const readTryRuns = tryRunReader(context)
  const hops: HopReader = createHopReader(context.files, context.project.stateDir)
  const stats = new Map<string, Timeline['entries'][number]['changed']>()
  /** Subject and author of each commit work no task made brought, by commit (commits never change). */
  const described = new Map<string, { subject: string | null; author: string | null }>()
  const sinks = new Set<TopicSink>()
  let current: ReviewSnapshot | null = null
  let rev = 0
  let building: Promise<ReviewSnapshot> | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let poll: ReturnType<typeof setInterval> | null = null
  let closed = false
  /** Something the review is made of changed since the last build began. */
  let stale = true
  let builtAt = 0
  let builtKey = ''

  async function build(): Promise<ReviewSnapshot> {
    stale = false
    builtKey = inputsKey(context)
    const view = context.index.view()
    const tasks: GraphTask[] = []
    for (const summary of view.tasks) {
      const task = context.index.task(summary.id)?.task
      if (task) tasks.push(task)
    }
    const runningRunners: Record<string, string> = {}
    for (const activity of view.activities) {
      if (activity.taskId && activity.attempt !== null && activity.runner)
        runningRunners[`${activity.taskId}/${activity.attempt}`] = activity.runner
    }
    const plan = await readPlan()
    await hops.refresh()
    const at = options.now().toISOString()
    const graph = buildWorkGraph({
      tasks,
      discovery: plan.discovery,
      missionRequirements: plan.mission,
      runningRunners,
      guidedRunning: guidedRunning(view.tasks),
      at,
    })
    const timeline = await timelineOf(hops.events(), tasks, plan.suite, view.supervisor.integration)
    if (options.previews) {
      await options.previews.refresh({ tasks, discovery: plan.record, entries: timeline.entries })
      withPreviews(timeline)
    }
    return { graph, timeline }
  }

  /** The timeline of these journal events, with change statistics. */
  async function timelineOf(
    events: TimelineEvent[],
    tasks: GraphTask[],
    suite: SuiteSetup | null,
    tip: string | null,
  ): Promise<Timeline> {
    const timeline = buildTimeline({
      events,
      tasks,
      tip,
      ...(suite ? { suite } : {}),
      ...(suite?.configured && suite.schedule === 'every-attempt' ? { tryRuns: await readTryRuns(events) } : {}),
    })
    if (options.git) {
      await addChangeStats(timeline.entries, options.git, stats)
      await describeOutside(timeline.entries, options.git, described)
    }
    return timeline
  }

  /** Each entry's preview count and capture state, from the previews index as it is. */
  function withPreviews(timeline: Timeline): void {
    if (!options.previews) return
    const counts = options.previews.counts()
    for (const entry of timeline.entries) {
      entry.previews = counts.get(entry.to) ?? 0
      const capture = options.previews.captures?.briefOf(entry.to) ?? null
      if (capture !== null) entry.capture = capture
    }
  }

  async function refresh(): Promise<void> {
    if (closed) return
    if (building) await building.catch(() => null)
    building = build()
    let next: ReviewSnapshot
    try {
      next = await building
    } finally {
      building = null
    }
    builtAt = Date.now()
    const previous = current
    current = next
    if (previous === null) {
      rev += 1
      return
    }
    // The graph's `at` moves on every build; it is not a change by itself.
    const changes = diffReview(previous, { ...next, graph: { ...next.graph, at: previous.graph.at } })
    if (changes !== null && changes.length === 0) {
      current = { ...next, graph: { ...next.graph, at: previous.graph.at } }
      return
    }
    rev += 1
    for (const sink of sinks) {
      if (changes === null) sink.snapshot(rev, next)
      else sink.delta(rev, changes as ReviewChange[] as Parameters<TopicSink['delta']>[1])
    }
  }

  function schedule(): void {
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void refresh().catch(() => {})
    }, options.debounceMs ?? 50)
  }

  function invalidate(): void {
    stale = true
    if (sinks.size > 0) schedule()
  }

  const unsubscribe = context.index.subscribe((_rev, changes) => {
    if (touchesReview(changes, builtKey, inputsKey(context))) invalidate()
  })
  const unsubscribeEvents = context.index.subscribeEvents((events) => {
    if (events.some((e) => HOP_TYPES.has(e.type) || PLAN_EVENT.test(e.type))) invalidate()
  })

  function watch(on: boolean): void {
    if (on && poll === null) {
      poll = setInterval(() => void refresh().catch(() => {}), options.pollMs ?? 15_000)
      poll.unref?.()
    } else if (!on && poll !== null) {
      clearInterval(poll)
      poll = null
    }
  }

  return {
    async snapshot() {
      if (current === null || stale || Date.now() - builtAt > (options.freshMs ?? 10_000)) await refresh()
      return current as ReviewSnapshot
    },
    refresh,
    async timelineAt(moment) {
      if (current === null) await refresh() // the previews index fills with the first build
      await hops.refresh()
      const tasks: GraphTask[] = []
      for (const summary of context.index.view().tasks) {
        const task = context.index.task(summary.id)?.task
        if (task) tasks.push(task)
      }
      const events = hops.events().filter((e) => Date.parse(e.ts) <= moment)
      const plan = await readPlan()
      const timeline = await timelineOf(events, tasks, plan.suite, null)
      timeline.tip = timeline.entries.at(-1)?.to ?? null
      withPreviews(timeline)
      return timeline
    },
    subscribe(sink) {
      sinks.add(sink)
      watch(true)
      if (stale && current !== null) schedule()
      void (async () => {
        try {
          const snapshot = current ?? (await this.snapshot())
          if (sinks.has(sink)) sink.snapshot(rev, snapshot)
        } catch (error) {
          sink.error(
            'internal',
            `the work graph could not be read: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      })()
      return () => {
        sinks.delete(sink)
        if (sinks.size === 0) watch(false)
      }
    },
    get rev() {
      return rev
    },
    close() {
      closed = true
      if (timer !== null) clearTimeout(timer)
      watch(false)
      unsubscribe()
      unsubscribeEvents()
      sinks.clear()
    },
  }
}
