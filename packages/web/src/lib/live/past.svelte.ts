/**
 * The past of a project (PRODUCT REV-8, RULINGS 22; lane F). In history mode (`?at=` on any project page)
 * views read the project and its tasks as they were at that moment, from the server's history routes
 * (`GET /api/projects/:p?at=`, `GET …/tasks/:task?at=`), instead of the live topics. A past view is read
 * once: the past does not change.
 *
 * The stores are the live ones (`ProjectStore`, the task page's store), filled by one snapshot, so every
 * view shows the past without knowing it; the shell says it is the past (UX §2).
 */
import {
  HistoryInfoSchema,
  JournalPageSchema,
  ProjectResponseSchema,
  TaskResponseSchema,
  type WorkGraph,
  WorkGraphSchema,
} from '@ratchet-ui/shared'
import { clock } from '../format/clock.svelte.ts'
import { momentWords } from '../format/moment.ts'
import { ApiError, api, errorWords } from './api.ts'
import { JournalStore } from './journal.svelte.ts'
import { ProjectStore } from './project.svelte.ts'

/** What a past snapshot is delivered into: a project store or a task store. */
export interface PastTarget {
  applySnapshot(rev: number, data: unknown): boolean
  fail(message: string, code?: string | null): void
}

/** A moment before the server's history of the project: say where it starts, in the viewer's time. */
async function beforeHistory(project: string, at: string): Promise<string | null> {
  try {
    const info = await api.get(`/api/projects/${encodeURIComponent(project)}/history`, HistoryInfoSchema)
    const starts = info.startsAt === null ? Number.NaN : Date.parse(info.startsAt)
    if (!Number.isFinite(starts) || Date.parse(at) >= starts) return null
    return `This server's history of the project starts ${momentWords(starts, clock.present)}; there is nothing to show before it.`
  } catch {
    return null
  }
}

function deliver(
  target: PastTarget,
  answer: Promise<{ rev: number; view: unknown }>,
  where: { project: string; at: string },
  signal: AbortSignal,
): void {
  answer
    .then((response) => {
      if (!signal.aborted) target.applySnapshot(response.rev, response.view)
    })
    .catch(async (error: unknown) => {
      if (signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return
      const code = error instanceof ApiError ? error.code : null
      const before = code === 'invalid' ? await beforeHistory(where.project, where.at) : null
      if (signal.aborted) return
      if (before !== null) target.fail(before, BEFORE_HISTORY)
      else target.fail(errorWords(error), code)
    })
}

/** The failure code of a moment before the server's history of the project. */
export const BEFORE_HISTORY = 'before-history'

const enc = encodeURIComponent

/** The project as it was at `at`; aborting `signal` drops the answer. */
export function pastProject(id: string, at: string, signal: AbortSignal): ProjectStore {
  const store = new ProjectStore(id)
  deliver(
    store,
    api.get(`/api/projects/${enc(id)}?at=${enc(at)}`, ProjectResponseSchema, signal),
    { project: id, at },
    signal,
  )
  return store
}

/** A task as it was at `at`, delivered into `target`. */
export function pastTask(project: string, task: string, at: string, target: PastTarget, signal: AbortSignal): void {
  deliver(
    target,
    api.get(`/api/projects/${enc(project)}/tasks/${enc(task)}?at=${enc(at)}`, TaskResponseSchema, signal),
    { project, at },
    signal,
  )
}

/** How many events of the journal a past page shows at first (earlier ones load on request, as live). */
const PAST_PAGE = 500

/**
 * The journal as it stood at `at`: the events up to the `seq` the project's view of that moment was
 * consistent with (`supervisor.asOfSeq`), the newest page of them.
 */
export function pastJournal(id: string, at: string, signal: AbortSignal): JournalStore {
  const store = new JournalStore(id)
  const read = async () => {
    const then = await api.get(`/api/projects/${enc(id)}?at=${enc(at)}`, ProjectResponseSchema, signal)
    const last = then.view.supervisor.asOfSeq
    const after = Math.max(0, last - PAST_PAGE)
    const page = await api.get(
      `/api/projects/${enc(id)}/journal?after=${after}&limit=${Math.min(PAST_PAGE, Math.max(1, last - after))}`,
      JournalPageSchema,
      signal,
    )
    return { rev: 0, view: { ...page, events: page.events.filter((event) => event.seq <= last), next: null } }
  }
  deliver(store, read(), { project: id, at }, signal)
  return store
}

/** The work graph of a past moment, as the Work map reads it. */
export interface PastGraph {
  status: 'loading' | 'ready' | 'error'
  graph: WorkGraph | null
  error: string | null
  /** `BEFORE_HISTORY` for a moment before the server's history of the project. */
  code: string | null
}

const LOADING: PastGraph = { status: 'loading', graph: null, error: null, code: null }

/**
 * The work graph of a project as it was at `at()` (`GET /api/projects/:p/graph?at=`), while the calling
 * component lives; nothing is asked in the present (`at()` null), where the live review topic holds it.
 */
export function usePastGraph(id: () => string | null, at: () => string | null): { readonly current: PastGraph } {
  let current = $state.raw<PastGraph>(LOADING)
  $effect(() => {
    const project = id()
    const moment = at()
    current = LOADING
    if (project === null || moment === null) return
    const controller = new AbortController()
    const target: PastTarget = {
      applySnapshot(_rev, data) {
        current = { status: 'ready', graph: data as WorkGraph, error: null, code: null }
        return true
      },
      fail(message, code = null) {
        current = { status: 'error', graph: null, error: message, code }
      },
    }
    const answer = api
      .get(`/api/projects/${enc(project)}/graph?at=${enc(moment)}`, WorkGraphSchema, controller.signal)
      .then((graph) => ({ rev: 0, view: graph }))
    deliver(target, answer, { project, at: moment }, controller.signal)
    return () => controller.abort()
  })
  return {
    get current() {
      return current
    },
  }
}

const starts = new Map<string, Promise<number | null>>()

/**
 * Where this server's history of a project starts (epoch ms), or null without history; asked once per
 * project and page load. Links to a past moment are offered only from there on.
 */
export function historyStart(projectId: string): Promise<number | null> {
  let known = starts.get(projectId)
  if (known === undefined) {
    known = api
      .get(`/api/projects/${enc(projectId)}/history`, HistoryInfoSchema)
      .then((info) => (info.startsAt === null ? null : Date.parse(info.startsAt)))
      .catch(() => {
        starts.delete(projectId)
        return null
      })
    starts.set(projectId, known)
  }
  return known
}

/** A moment shortly after a change, so a past view shows the change made (the server sees it within seconds). */
export const AFTER_CHANGE_MS = 10_000

/**
 * Agent runs as they were at `at` (history mode): runs that started later are left out, and a run that
 * ended later is shown running, with no outcome yet. Its usage figures are its final ones (no record keeps
 * them by moment).
 */
export function runsAsOf<T extends { startedAt: string | null; endedAt: string | null }>(
  runs: readonly T[],
  at: string | null,
): T[] {
  if (at === null) return [...runs]
  const moment = Date.parse(at)
  if (!Number.isFinite(moment)) return [...runs]
  const out: T[] = []
  for (const run of runs) {
    const started = run.startedAt === null ? Number.NaN : Date.parse(run.startedAt)
    if (!Number.isFinite(started) || started > moment) continue
    const ended = run.endedAt === null ? Number.NaN : Date.parse(run.endedAt)
    out.push(
      Number.isFinite(ended) && ended > moment
        ? { ...run, endedAt: null, status: 'running', ended: null, outcome: null, killReason: null }
        : run,
    )
  }
  return out
}

/**
 * A run's conversation as it stood at `at` (history mode): the events up to the first one written after the
 * moment (events without a time stay where they are in the order). Unchanged in the present.
 */
export function eventsUntil<T extends { ts: string | null; tsObserved: string | null }>(
  events: readonly T[],
  at: string | null,
): readonly T[] {
  if (at === null) return events
  const moment = Date.parse(at)
  if (!Number.isFinite(moment)) return events
  const cut = events.findIndex((event) => {
    const time = event.ts ?? event.tsObserved
    return time !== null && Date.parse(time) > moment
  })
  return cut < 0 ? events : events.slice(0, cut)
}
