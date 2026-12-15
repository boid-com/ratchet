/**
 * REST routes of agent runs (ARCHITECTURE §11): the list with filters, one run, pages of its events, and what
 * its worker said about the operator's messages. Thin: the work is in `runs/`.
 */
import {
  errorBody,
  type GuidanceWords,
  RUN_ROLES,
  RUN_STATUSES,
  RUNTIMES,
  type RunEventsPage,
  type RunQuery,
  type RunRole,
  type RunStatus,
  type Runtime,
} from '@ratchet-ui/shared'
import type { Context, Hono } from 'hono'
import type { ServerContext } from '../module.ts'
import { guidanceWords } from '../runs/guidance-words.ts'
import type { RunsService } from '../runs/service.ts'
import { page, withEventUsage } from '../runs/transcript.ts'

/** The most runs `?usage=transcripts` completes: a task's runs, not a whole project's (each is a transcript read). */
const MAX_COMPLETED = 60

export function runRoutes(api: Hono, server: ServerContext, service: RunsService): void {
  api.get('/projects/:p/runs', async (c) => {
    const project = server.project(c.req.param('p'))
    if (project === null) return notFound(c, 'no such project')
    const query = runQuery(c.req.query())
    if (typeof query === 'string') return c.json(errorBody('invalid', query), 400)
    const listed = await service.index(project).list(query)
    if (c.req.query('usage') !== 'transcripts' || listed.runs.length > MAX_COMPLETED) return c.json(listed)
    // `?usage=transcripts` (the Task page's usage, lane F): each run's figures as its own page shows them,
    // completed from its transcript (a DSH session log carries the input and cached tokens the journal lacks).
    const transcripts = service.transcripts(project)
    const runs = await Promise.all(
      listed.runs.map(async (run) => {
        if (run.sources.length === 0) return run
        try {
          return withEventUsage(run, await transcripts.events(run))
        } catch {
          return run
        }
      }),
    )
    return c.json({ ...listed, runs })
  })

  api.get('/projects/:p/runs/:run', async (c) => {
    const project = server.project(c.req.param('p'))
    if (project === null) return notFound(c, 'no such project')
    const run = await service.index(project).get(c.req.param('run'))
    if (run === null) return notFound(c, 'no such run')
    return c.json(withEventUsage(run, await service.transcripts(project).events(run)))
  })

  api.get('/projects/:p/runs/:run/events', async (c) => {
    const project = server.project(c.req.param('p'))
    if (project === null) return notFound(c, 'no such project')
    const run = await service.index(project).get(c.req.param('run'))
    if (run === null) return notFound(c, 'no such run')
    const request = pageRequest(c.req.query())
    if (typeof request === 'string') return c.json(errorBody('invalid', request), 400)
    const events = await service.transcripts(project).events(run)
    const body: RunEventsPage = { run: withEventUsage(run, events), ...page(events, request) }
    return c.json(body)
  })

  // What the worker said about the operator's messages it was given (lane G, follow-up item 4).
  api.get('/projects/:p/runs/:run/guidance-words', async (c) => {
    const project = server.project(c.req.param('p'))
    if (project === null) return notFound(c, 'no such project')
    const run = await service.index(project).get(c.req.param('run'))
    if (run === null) return notFound(c, 'no such run')
    const body: GuidanceWords = { run: run.id, words: guidanceWords(await service.transcripts(project).events(run)) }
    return c.json(body)
  })
}

function notFound(c: Context, message: string) {
  return c.json(errorBody('not_found', message), 404)
}

/** `?role=worker,verify&task=T1&runtime=dsh&status=running&outcome=accepted&from=…&to=…` */
export function runQuery(params: Record<string, string>): RunQuery | string {
  const query: RunQuery = {}
  const list = <T extends string>(name: string, allowed: readonly T[] | null): T[] | string | undefined => {
    const value = params[name]
    if (value === undefined || value === '') return undefined
    const items = value.split(',').filter((item) => item !== '')
    const wrong = allowed === null ? undefined : items.find((item) => !(allowed as readonly string[]).includes(item))
    return wrong === undefined ? (items as T[]) : `unknown ${name} "${wrong}"`
  }
  const role = list<RunRole>('role', RUN_ROLES)
  const runtime = list<Runtime>('runtime', RUNTIMES)
  const status = list<RunStatus>('status', RUN_STATUSES)
  const outcome = list<string>('outcome', null)
  for (const value of [role, runtime, status, outcome]) if (typeof value === 'string') return value
  if (role) query.role = role as RunRole[]
  if (runtime) query.runtime = runtime as Runtime[]
  if (status) query.status = status as RunStatus[]
  if (outcome) query.outcome = outcome as string[]
  if (params.task) query.task = params.task
  for (const name of ['from', 'to'] as const) {
    const value = params[name]
    if (value === undefined || value === '') continue
    if (Number.isNaN(Date.parse(value))) return `${name} is not a time`
    query[name] = value
  }
  return query
}

export function pageRequest(
  params: Record<string, string>,
): { after?: number; before?: number; limit?: number } | string {
  const request: { after?: number; before?: number; limit?: number } = {}
  for (const name of ['after', 'before', 'limit'] as const) {
    const value = params[name]
    if (value === undefined || value === '') continue
    if (!/^-?\d+$/.test(value)) return `${name} must be a whole number`
    request[name] = Number(value)
  }
  if (request.after !== undefined && request.before !== undefined) return 'give after or before, not both'
  return request
}
