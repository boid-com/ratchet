/**
 * The summary (F2), the time series (F3) and the past work graph (REV-8) of one project, assembled from the
 * history store, the live index (task titles of today) and the project's files (configuration, plan).
 */
import { type RunSummary, type Series, TASK_DETAIL_KIND, type TaskView, type WorkGraph } from '@ratchet-ui/shared'
import { pricingOf } from '../live/derive/pricing.ts'
import type { ProjectContext } from '../module.ts'
import { stateLayout } from '../ratchet/paths.ts'
import { readConfig } from '../ratchet/read/config.ts'
import { buildWorkGraph, type GraphTask, guidedRunning } from '../review/graph.ts'
import type { planReader } from '../review/live.ts'
import { VIEW_KINDS, viewFromEntries } from './entities.ts'
import { SERIES } from './recorder.ts'
import { type Interval, SERIES_TYPES, seriesOf } from './series.ts'
import type { HistoryStore, StoredSample } from './store.ts'
import { type BudgetSample, SUMMARY_TYPES, summarize } from './summary.ts'

const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)

function budgetSamples(samples: readonly StoredSample[]): BudgetSample[] {
  return samples.map((sample) => {
    const value = sample.value as { day?: unknown; calls?: unknown; usd?: unknown }
    return {
      atMs: sample.atMs,
      day: typeof value.day === 'string' ? value.day : null,
      calls: num(value.calls),
      usd: num(value.usd),
    }
  })
}

/** What happened in `[fromMs, toMs)` (REV-9). */
export async function summaryFor(
  store: HistoryStore,
  context: ProjectContext,
  fromMs: number,
  toMs: number,
): Promise<RunSummary> {
  const id = context.project.id
  const config = readConfig(await context.files.read(stateLayout(context.project.stateDir).config)).facts
  return summarize({
    fromMs,
    toMs,
    events: store.eventsBetween(id, fromMs, toMs, SUMMARY_TYPES),
    coveredFromMs: store.firstEventMs(id),
    titles: new Map(context.index.view().tasks.map((task) => [task.id, task.title])),
    budget: budgetSamples(store.samples(id, SERIES.budget, fromMs, toMs, true)),
    pricing: pricingOf(config),
  })
}

/** Finished intervals of a sample series, from the field holding their start. */
function intervals(samples: readonly StoredSample[], start: string, keep: (value: Record<string, unknown>) => boolean) {
  const out: Interval[] = []
  for (const sample of samples) {
    const value = sample.value as Record<string, unknown>
    const from = typeof value[start] === 'string' ? Date.parse(value[start] as string) : Number.NaN
    if (keep(value) && Number.isFinite(from) && from <= sample.atMs) out.push({ fromMs: from, toMs: sample.atMs })
  }
  return out
}

/** Activities that are a run of the full suite: in a try's gate, or measuring a commit (a baseline, a batch). */
const SUITE_KINDS = new Set(['regression', 'baseline'])

/**
 * The runs of the full suite this server saw end in `(fromMs, toMs]` (SET-1). Ratchet records no length for
 * a baseline or batched run, so these are timed from the activity as it was seen: from its `startedAt` to
 * when it was gone.
 */
export function suiteRuns(store: HistoryStore, projectId: string, fromMs: number, toMs: number): Interval[] {
  return intervals(store.samples(projectId, SERIES.activity, fromMs, toMs), 'startedAt', (value) =>
    SUITE_KINDS.has(String(value.kind)),
  )
}

/** The time series of `[fromMs, toMs)` (NOW-10, SET-1). */
export async function seriesFor(
  store: HistoryStore,
  context: ProjectContext,
  fromMs: number,
  toMs: number,
): Promise<Series> {
  const id = context.project.id
  const config = readConfig(await context.files.read(stateLayout(context.project.stateDir).config)).facts
  return seriesOf({
    fromMs,
    toMs,
    events: store.eventsBetween(id, fromMs, toMs, SERIES_TYPES),
    coveredFromMs: store.firstEventMs(id),
    budget: budgetSamples(store.samples(id, SERIES.budget, fromMs - 1, toMs)),
    isFrontier: (runner) => config.runners[runner]?.frontier === true,
    roles: { planner: config.roles.planner, manager: config.roles.manager, auditor: config.roles.auditor },
    suiteRuns: suiteRuns(store, id, fromMs, toMs),
    commandWaits: intervals(store.samples(id, SERIES.wait, fromMs, toMs), 'since', () => true),
  })
}

/**
 * The work graph as it was at `atMs` (REV-8): the tasks, their records and what was running then. The
 * requirements and elements they hang under are the plan's as it is now (history keeps no copy of it; an
 * approved plan rarely changes). Null when nothing was recorded for that moment.
 */
export async function graphAt(
  store: HistoryStore,
  context: ProjectContext,
  readPlan: ReturnType<typeof planReader>,
  atMs: number,
): Promise<WorkGraph | null> {
  const id = context.project.id
  const entries = store
    .asOf(id, atMs, VIEW_KINDS)
    .map((version) => ({ kind: version.kind, key: version.key, value: version.value }))
  const view = viewFromEntries(entries, context.project)
  if (view === null) return null
  const details = new Map(store.asOf(id, atMs, [TASK_DETAIL_KIND]).map((version) => [version.key, version.value]))
  const tasks: GraphTask[] = []
  for (const summary of view.tasks) {
    const detail = details.get(summary.id) as TaskView | undefined
    if (detail !== undefined) tasks.push(detail.task)
  }
  const runningRunners: Record<string, string> = {}
  for (const activity of view.activities) {
    if (activity.taskId && activity.attempt !== null && activity.runner)
      runningRunners[`${activity.taskId}/${activity.attempt}`] = activity.runner
  }
  const plan = await readPlan()
  return buildWorkGraph({
    tasks,
    discovery: plan.discovery,
    missionRequirements: plan.mission,
    runningRunners,
    guidedRunning: guidedRunning(view.tasks),
    at: new Date(atMs).toISOString(),
  })
}
