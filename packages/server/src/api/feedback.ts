/**
 * REST routes of feedback (ARCHITECTURE §11, §15): `GET` a project's items (optionally those about one
 * preview, task or version), `POST` a new one, `PATCH` how it was routed. Thin: the work is in
 * `review/feedback/`.
 */
import { errorBody, FeedbackCreateSchema, type FeedbackList, FeedbackRouteUpdateSchema } from '@ratchet-ui/shared'
import type { Context, Hono } from 'hono'
import * as v from 'valibot'
import { FeedbackError, type FeedbackService } from '../review/feedback/service.ts'
import { guarded, notFound } from './previews.ts'

const invalid = (c: Context, issues: v.BaseIssue<unknown>[]) =>
  c.json(errorBody('invalid', issues.map((i) => `${v.getDotPath(i) ?? 'body'}: ${i.message}`).join('; ')), 400)

function failure(c: Context, error: unknown): Response {
  if (!(error instanceof FeedbackError)) throw error
  const status = error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 400
  return c.json(errorBody(error.code, error.message), status)
}

export function feedbackRoutes(api: Hono, lookup: (projectId: string) => FeedbackService | null): void {
  api.get('/projects/:p/feedback', async (c) => {
    const service = lookup(c.req.param('p'))
    if (!service) return notFound(c, `no project ${c.req.param('p')}`)
    const filter = {
      ...(c.req.query('preview') ? { previewId: c.req.query('preview') as string } : {}),
      ...(c.req.query('task') ? { taskId: c.req.query('task') as string } : {}),
      ...(c.req.query('commit') ? { commit: c.req.query('commit') as string } : {}),
    }
    const body: FeedbackList = { items: await service.list(filter) }
    return c.json(body)
  })

  api.post('/projects/:p/feedback', async (c) => {
    const refused = guarded(c, true)
    if (refused) return refused
    const service = lookup(c.req.param('p'))
    if (!service) return notFound(c, `no project ${c.req.param('p')}`)
    const parsed = v.safeParse(FeedbackCreateSchema, await c.req.json().catch(() => null))
    if (!parsed.success) return invalid(c, parsed.issues)
    try {
      return c.json(await service.create(parsed.output), 201)
    } catch (error) {
      return failure(c, error)
    }
  })

  api.patch('/projects/:p/feedback/:id', async (c) => {
    const refused = guarded(c, true)
    if (refused) return refused
    const service = lookup(c.req.param('p'))
    if (!service) return notFound(c, `no project ${c.req.param('p')}`)
    const parsed = v.safeParse(FeedbackRouteUpdateSchema, await c.req.json().catch(() => null))
    if (!parsed.success) return invalid(c, parsed.issues)
    try {
      return c.json(await service.route(c.req.param('id'), parsed.output))
    } catch (error) {
      return failure(c, error)
    }
  })
}
