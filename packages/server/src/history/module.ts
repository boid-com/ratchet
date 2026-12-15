/**
 * The history module (ARCHITECTURE §8, PRODUCT REV-8, RULINGS 22): records every registered project while
 * the server runs and answers for the past.
 *
 * Routes (all read-only):
 *   GET /api/projects/:p?at=<ISO>              the project view as it was then (`ProjectResponse` + `history`)
 *   GET /api/projects/:p/tasks/:task?at=<ISO>  the task view as it was then
 *   GET /api/projects/:p/graph?at=<ISO>        the work graph as it was then (`WorkGraph`; the Work map)
 *   GET /api/projects/:p/journal?after=…       answered from the mirror when the live index no longer holds
 *                                              the events asked for (Ratchet rotated them away)
 *   GET /api/projects/:p/history               where history starts and what it holds (`HistoryInfo`)
 *   GET /api/projects/:p/history/versions?kind=&id=&values=1&from=&to=&limit=   versions of one record
 *   GET /api/projects/:p/summary?from=&to=     what happened between two moments (`RunSummary`, REV-9)
 *   GET /api/projects/:p/summary/last-look     when the signed-in user last looked, and what happened since
 *   PUT /api/projects/:p/summary/last-look     the user looked now (or at `at`)
 *   GET /api/projects/:p/series?from=&to=      time series for Health and Settings (`Series`, NOW-10, SET-1)
 *   GET /api/history/retention                 how long history is kept, and what each project keeps
 *   PUT /api/history/retention                 change it (`{ keepDays }`); old history is forgotten at once
 *
 * The first four share their paths with the core and review modules: this module is registered before them
 * and passes every request it does not answer on (`next()`), so without a database they answer as before.
 */
import {
  errorBody,
  type HistoryInfo,
  type HistoryMark,
  type HistoryRetention,
  HistoryRetentionUpdateSchema,
  type JournalPage,
  type LastLook,
  LastLookUpdateSchema,
  type ProjectResponse,
  TASK_DETAIL_KIND,
  type TaskResponse,
  type TaskView,
  type VersionList,
} from '@ratchet-ui/shared'
import type { Context, Next } from 'hono'
import * as v from 'valibot'
import type { ProjectContext, ServerContext, ServerModule } from '../module.ts'
import { isTransientName, stateLayout, TASK_ID } from '../ratchet/paths.ts'
import { planReader } from '../review/live.ts'
import { servedTaskView, VIEW_KINDS, viewFromEntries } from './entities.ts'
import { graphAt, seriesFor, summaryFor } from './queries.ts'
import { ProjectRecorder } from './recorder.ts'
import { DEFAULT_KEEP_DAYS, KEEP_DAYS_WORDS, keepDaysOf, pruneSteps, setKeepDays } from './retention.ts'
import { HistoryStore } from './store.ts'

export interface HistoryModuleOptions {
  /** How long the recorders batch changes before one write. Default 1000 ms. */
  flushMs?: number
}

/** The most journal events one page returns (the core module's limit). */
const PAGE_LIMIT = 1000

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString())
const DAY_MS = 86_400_000
/** The longest window a summary or a series answers for. */
const MAX_WINDOW_MS = 31 * DAY_MS
/** How often old history is forgotten (also at start and when the setting changes). */
const PRUNE_EVERY_MS = 3_600_000

/** A moment from `?at=`: an ISO-8601 time with a date and a time of day. */
function parseMoment(text: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text)) return null
  const ms = Date.parse(text)
  return Number.isFinite(ms) ? ms : null
}

/** The evidence file names of each try of a task, as they are on disk now (the read-only file layer). */
async function evidenceFiles(context: ProjectContext, taskId: string, view: TaskView): Promise<Map<number, string[]>> {
  const files = new Map<number, string[]>()
  if (!TASK_ID.test(taskId)) return files
  const root = stateLayout(context.project.stateDir).evidenceRoot
  await Promise.all(
    view.attempts.map(async (attempt) => {
      const names = (await context.files.list(`${root}/${taskId}/${attempt.n}`)) ?? []
      files.set(attempt.n, names.filter((name) => !isTransientName(name)).sort())
    }),
  )
  return files
}

export function historyModule(options: HistoryModuleOptions = {}): ServerModule {
  let server: ServerContext | null = null
  let store: HistoryStore | null = null
  const recorders = new Map<string, ProjectRecorder>()
  /** The plan reader of each open project (it re-reads the plan's files only when they change). */
  const plans = new WeakMap<ProjectContext, ReturnType<typeof planReader>>()
  let unsubscribe: (() => void) | null = null
  let pruneTimer: ReturnType<typeof setInterval> | null = null
  let prunedAt: number | null = null

  /**
   * Forget what the retention setting lets go of, in every project's history (`retention.ts`), a day at a
   * time with the event loop free between days. One pass at a time: a pass asked for while one runs follows
   * it, so a changed setting is applied in full.
   */
  let pruning: Promise<void> = Promise.resolve()
  const prune = (): Promise<void> => {
    pruning = pruning.then(async () => {
      if (server === null || store === null || server.db === null) return
      const keep = keepDaysOf(server.db)
      const now = server.now().getTime()
      try {
        for (const id of store.projectIds()) {
          for (const step of pruneSteps(store, id, now, keep, MAX_WINDOW_MS)) {
            if (store === null) return // the server is stopping
            store.prune(id, step.cutoffMs, step.keepEventsFromMs)
            await new Promise((resolve) => setImmediate(resolve))
          }
        }
        prunedAt = now
      } catch (error) {
        server?.log('warn', `history: could not forget old history (${String(error)})`)
      }
    })
    return pruning
  }

  const retention = (): HistoryRetention | null => {
    if (server === null || store === null || server.db === null) return null
    const keeper = store
    return {
      keepDays: keepDaysOf(server.db),
      defaultDays: DEFAULT_KEEP_DAYS,
      projects: keeper
        .projectIds()
        .map((projectId) => ({ projectId, startsAt: iso(keeper.startsAt(projectId)), bytes: keeper.bytes(projectId) })),
      prunedAt: iso(prunedAt),
    }
  }

  /** Start a recorder for every registered project, stop those of removed or reopened ones. */
  const sync = () => {
    if (server === null || store === null) return
    const contexts = new Map(server.projects().map((context) => [context.project.id, context]))
    for (const [id, recorder] of recorders) {
      if (contexts.get(id) === recorder.context) continue
      recorder.stop()
      recorders.delete(id)
    }
    for (const [id, context] of contexts) {
      if (recorders.has(id)) continue
      const recorder = new ProjectRecorder({
        store,
        context,
        now: server.now,
        log: server.log,
        ...(options.flushMs !== undefined ? { flushMs: options.flushMs } : {}),
      })
      recorder.ready.catch((error: unknown) =>
        server?.log('error', `history of ${id}: could not start recording (${String(error)})`),
      )
      recorders.set(id, recorder)
    }
  }

  /**
   * The project and its recorder, ready and with everything written; null when there is no history. With
   * `current`, the journal is first read to its end, so an answer about "until now" counts every event
   * Ratchet has written, also one a file event has not reported yet (a loaded machine).
   */
  const recorderOf = async (
    c: Context,
    { current = false }: { current?: boolean } = {},
  ): Promise<{ context: ProjectContext; recorder: ProjectRecorder } | null> => {
    const id = c.req.param('p') ?? ''
    const context = server?.project(id) ?? null
    const recorder = recorders.get(id)
    if (context === null || recorder === undefined || recorder.context !== context) return null
    await recorder.ready
    if (current) await context.index.catchUp?.()
    recorder.flush()
    return { context, recorder }
  }

  /** `?at=` checked against where history starts: the moment, or the error response to send. */
  const momentOf = (c: Context, recorder: ProjectRecorder): { ms: number; mark: HistoryMark } | Response => {
    const text = c.req.query('at') ?? ''
    const ms = parseMoment(text)
    if (ms === null) return c.json(errorBody('invalid', 'at must be an ISO-8601 time, like 2026-11-19T01:30:00Z'), 400)
    const startsAt = recorder.startsAt
    if (startsAt === null || ms < startsAt) {
      const starts = iso(startsAt)
      return c.json(
        errorBody('invalid', `this server's history of the project starts at ${starts}`, { startsAt: starts }),
        400,
      )
    }
    const at = new Date(ms).toISOString()
    return { ms: Math.min(ms, server?.now().getTime() ?? ms), mark: { at, startsAt: iso(startsAt) ?? at } }
  }

  /** `from` and `to` of a window (`to` defaults to now, `from` to `defaultFrom`), or the error to send. */
  const windowOf = (c: Context, defaultFromMs: number | null): { fromMs: number; toMs: number } | Response => {
    const now = server?.now().getTime() ?? Date.now()
    const toText = c.req.query('to')
    const toMs = toText === undefined ? now : parseMoment(toText)
    const fromText = c.req.query('from')
    const fromMs = fromText === undefined ? defaultFromMs : parseMoment(fromText)
    if (toMs === null || fromMs === null)
      return c.json(errorBody('invalid', 'from and to must be ISO-8601 times, like 2026-11-19T01:30:00Z'), 400)
    if (fromMs > toMs || toMs - fromMs > MAX_WINDOW_MS)
      return c.json(errorBody('invalid', 'from must come before to, at most 31 days earlier'), 400)
    return { fromMs, toMs }
  }

  return {
    name: 'history',
    start(context) {
      server = context
      if (context.db === null) return
      store = new HistoryStore(context.db)
      sync()
      void prune()
      pruneTimer = setInterval(() => void prune(), PRUNE_EVERY_MS)
      pruneTimer.unref?.()
      unsubscribe = context.onProjectsChanged?.(sync) ?? null
    },
    async stop() {
      if (pruneTimer !== null) clearInterval(pruneTimer)
      pruneTimer = null
      unsubscribe?.()
      unsubscribe = null
      for (const recorder of recorders.values()) recorder.stop()
      await Promise.allSettled([...recorders.values()].map((recorder) => recorder.ready))
      recorders.clear()
      store = null
    },
    routes(api) {
      api.get('/history/retention', (c: Context) => {
        const body = retention()
        if (body === null) return c.json(errorBody('not_found', 'this server keeps no history'), 404)
        return c.json(body)
      })

      api.put('/history/retention', async (c: Context) => {
        if (server === null || server.db === null || retention() === null)
          return c.json(errorBody('not_found', 'this server keeps no history'), 404)
        const parsed = v.safeParse(HistoryRetentionUpdateSchema, await c.req.json().catch(() => null))
        if (!parsed.success) return c.json(errorBody('invalid', KEEP_DAYS_WORDS), 400)
        setKeepDays(server.db, parsed.output.keepDays)
        for (const recorder of recorders.values()) recorder.flush()
        await prune()
        return c.json(retention())
      })

      api.get('/projects/:p', async (c: Context, next: Next) => {
        if (c.req.query('at') === undefined) return next()
        const found = await recorderOf(c)
        if (found === null || store === null) return next()
        const moment = momentOf(c, found.recorder)
        if (moment instanceof Response) return moment
        const entries = store
          .asOf(found.recorder.projectId, moment.ms, VIEW_KINDS)
          .map((version) => ({ kind: version.kind, key: version.key, value: version.value }))
        const view = viewFromEntries(entries, found.context.project)
        if (view === null) return c.json(errorBody('not_found', 'nothing was recorded for that moment'), 404)
        const body: ProjectResponse = { rev: found.context.index.rev, view, history: moment.mark }
        return c.json(body)
      })

      api.get('/projects/:p/tasks/:task', async (c: Context, next: Next) => {
        if (c.req.query('at') === undefined) return next()
        const found = await recorderOf(c)
        if (found === null || store === null) return next()
        const moment = momentOf(c, found.recorder)
        if (moment instanceof Response) return moment
        const taskId = c.req.param('task') ?? ''
        const stored = store.oneAsOf(found.recorder.projectId, TASK_DETAIL_KIND, taskId, moment.ms)
        if (stored === null) return c.json(errorBody('not_found', 'the task did not exist at that moment'), 404)
        const pastView = stored.value as TaskView
        const view = servedTaskView(pastView, await evidenceFiles(found.context, taskId, pastView))
        const body: TaskResponse = { rev: found.context.index.rev, view, history: moment.mark }
        return c.json(body)
      })

      api.get('/projects/:p/graph', async (c: Context, next: Next) => {
        if (c.req.query('at') === undefined) return next()
        const found = await recorderOf(c)
        if (found === null || store === null) return next()
        const moment = momentOf(c, found.recorder)
        if (moment instanceof Response) return moment
        let readPlan = plans.get(found.context)
        if (readPlan === undefined) {
          readPlan = planReader(found.context)
          plans.set(found.context, readPlan)
        }
        const graph = await graphAt(store, found.context, readPlan, moment.ms)
        if (graph === null) return c.json(errorBody('not_found', 'nothing was recorded for that moment'), 404)
        return c.json(graph)
      })

      api.get('/projects/:p/journal', async (c: Context, next: Next) => {
        const after = Number(c.req.query('after') ?? '0')
        const limit = Number(c.req.query('limit') ?? '200')
        if (!Number.isInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > PAGE_LIMIT)
          return next()
        // The live index answers whenever it still holds the event after `after`.
        const held = server?.project(c.req.param('p') ?? '')?.index.events(Number.MAX_SAFE_INTEGER, 1).firstSeq
        if (held === undefined || (held !== null && after >= held - 1)) return next()
        const found = await recorderOf(c)
        if (found === null || store === null) return next()
        const type = c.req.query('type')
        const events = store.events(found.recorder.projectId, after, limit, type)
        const body: JournalPage = {
          events,
          next: events.length === limit ? (events.at(-1)?.seq ?? null) : null,
          firstSeq: store.journalStats(found.recorder.projectId).firstSeq,
        }
        return c.json(body)
      })

      api.get('/projects/:p/history', async (c: Context) => {
        const found = await recorderOf(c)
        if (found === null || store === null)
          return c.json(errorBody('not_found', 'this server keeps no history of that project'), 404)
        const id = found.recorder.projectId
        const versions = store.versionStats(id)
        const journal = store.journalStats(id)
        const body: HistoryInfo = {
          startsAt: iso(found.recorder.startsAt),
          lastAt: iso(versions.lastMs),
          journal: {
            firstSeq: journal.firstSeq,
            firstAt: iso(journal.firstMs),
            lastSeq: journal.lastSeq,
            lastAt: iso(journal.lastMs),
            events: journal.events,
          },
          watched: store.watched(id).map((period) => ({
            from: new Date(period.fromMs).toISOString(),
            to: new Date(period.toMs).toISOString(),
          })),
          versions: versions.count,
          bytes: versions.bytes + journal.bytes,
        }
        return c.json(body)
      })

      api.get('/projects/:p/summary', async (c: Context) => {
        const found = await recorderOf(c, { current: true })
        if (found === null || store === null)
          return c.json(errorBody('not_found', 'this server keeps no history of that project'), 404)
        if (c.req.query('from') === undefined) return c.json(errorBody('invalid', 'from is required'), 400)
        const window = windowOf(c, null)
        if (window instanceof Response) return window
        return c.json(await summaryFor(store, found.context, window.fromMs, window.toMs))
      })

      api.get('/projects/:p/summary/last-look', async (c: Context) => {
        const found = await recorderOf(c, { current: true })
        if (found === null || store === null || server === null)
          return c.json(errorBody('not_found', 'this server keeps no history of that project'), 404)
        const at = store.lastLook(server.user, found.recorder.projectId)
        const now = server.now().getTime()
        const body: LastLook = {
          at: iso(at),
          summary: at === null ? null : await summaryFor(store, found.context, Math.max(at, now - MAX_WINDOW_MS), now),
        }
        return c.json(body)
      })

      api.put('/projects/:p/summary/last-look', async (c: Context) => {
        const found = await recorderOf(c)
        if (found === null || store === null || server === null)
          return c.json(errorBody('not_found', 'this server keeps no history of that project'), 404)
        const parsed = v.safeParse(LastLookUpdateSchema, await c.req.json().catch(() => null))
        if (!parsed.success) return c.json(errorBody('invalid', 'the body must be {} or { "at": "<ISO time>" }'), 400)
        // A look only moves forward: an older summary (another tab, a slower device) cannot undo a later look.
        const now = server.now().getTime()
        const asked = parsed.output.at === undefined ? now : Math.min(Date.parse(parsed.output.at), now)
        const at = Math.max(asked, store.lastLook(server.user, found.recorder.projectId) ?? asked)
        store.setLastLook(server.user, found.recorder.projectId, at)
        const body: LastLook = { at: iso(at), summary: null }
        return c.json(body)
      })

      api.get('/projects/:p/series', async (c: Context) => {
        const found = await recorderOf(c, { current: true })
        if (found === null || store === null || server === null)
          return c.json(errorBody('not_found', 'this server keeps no history of that project'), 404)
        const window = windowOf(c, server.now().getTime() - 7 * DAY_MS)
        if (window instanceof Response) return window
        return c.json(await seriesFor(store, found.context, window.fromMs, window.toMs))
      })

      api.get('/projects/:p/history/versions', async (c: Context) => {
        const found = await recorderOf(c)
        if (found === null || store === null)
          return c.json(errorBody('not_found', 'this server keeps no history of that project'), 404)
        const kind = c.req.query('kind') ?? ''
        const id = c.req.query('id') ?? ''
        if (!VIEW_KINDS.includes(kind) && kind !== TASK_DETAIL_KIND)
          return c.json(
            errorBody('invalid', `kind must be one of ${[...VIEW_KINDS, TASK_DETAIL_KIND].join(', ')}`),
            400,
          )
        const values = c.req.query('values') === '1'
        const fromText = c.req.query('from')
        const toText = c.req.query('to')
        const fromMs = fromText === undefined ? undefined : parseMoment(fromText)
        const toMs = toText === undefined ? undefined : parseMoment(toText)
        const limit = Number(c.req.query('limit') ?? '200')
        if (fromMs === null || toMs === null || !Number.isInteger(limit) || limit < 1 || limit > 2000)
          return c.json(errorBody('invalid', 'from and to must be ISO-8601 times; limit between 1 and 2000'), 400)
        const page = store.versions(found.recorder.projectId, kind, id, {
          withValues: values,
          limit,
          ...(fromMs === undefined ? {} : { fromMs }),
          ...(toMs === undefined ? {} : { toMs }),
        })
        const body: VersionList = {
          kind,
          id,
          versions: page.versions.map((version) => ({
            at: iso(version.fromMs) ?? '',
            until: iso(version.toMs),
            seq: version.seq,
            ...(values ? { value: version.value } : {}),
          })),
          more: page.more,
        }
        return c.json(body)
      })
    },
  }
}
