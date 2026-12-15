/**
 * REST routes of the review area (ARCHITECTURE §11): the work graph, the timeline and both together.
 * Thin: everything is computed in `review/`.
 */
import { ERROR_STATUS, errorBody } from '@ratchet-ui/shared'
import type { Hono } from 'hono'
import type { ProjectReview } from '../review/live.ts'

/** Resolve a project id to its live review state, or null when the project is unknown. */
export type ReviewLookup = (projectId: string) => ProjectReview | null

export function reviewRoutes(api: Hono, lookup: ReviewLookup): void {
  const notFound = (id: string) => errorBody('not_found', `no project ${id}`)

  api.get('/projects/:p/review', async (c) => {
    const review = lookup(c.req.param('p'))
    if (!review) return c.json(notFound(c.req.param('p')), ERROR_STATUS.not_found as 404)
    return c.json(await review.snapshot())
  })

  api.get('/projects/:p/graph', async (c) => {
    const review = lookup(c.req.param('p'))
    if (!review) return c.json(notFound(c.req.param('p')), ERROR_STATUS.not_found as 404)
    return c.json((await review.snapshot()).graph)
  })

  api.get('/projects/:p/timeline', async (c) => {
    const review = lookup(c.req.param('p'))
    if (!review) return c.json(notFound(c.req.param('p')), ERROR_STATUS.not_found as 404)
    // `?at=<ISO time>`: the timeline as it was then (REV-8), rebuilt from the journal up to that moment.
    const at = c.req.query('at')
    if (at !== undefined) {
      const moment = Date.parse(at)
      if (Number.isNaN(moment)) return c.json(errorBody('invalid', 'at: not a time'), 400)
      return c.json(await review.timelineAt(moment))
    }
    return c.json((await review.snapshot()).timeline)
  })
}
