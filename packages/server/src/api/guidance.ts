/**
 * REST routes for guidance (ARCHITECTURE §11, §14). `POST` checks a message and, unless `check: true`,
 * sends it through the command queue; `GET` lists a project's messages with their life, oldest first.
 * State-changing requests need the `X-Ratchet-UI: 1` header and a JSON body (§9.1).
 */
import { type GuidanceTarget, GuidanceTargetSchema, IssueGuidanceRequestSchema } from '@ratchet-ui/shared'
import type { Context, Hono } from 'hono'
import * as v from 'valibot'
import { CommandsError } from '../commands/service.ts'
import type { GuidanceService } from '../guidance/service.ts'
import { body, failure, validated } from './commands.ts'

export interface GuidanceApiOptions {
  readonly service: () => GuidanceService
  /** The author of a message: `ui:<name>` (ruling 24). */
  actor(context: Context): string
}

/** `?task=<id>`, `?target=planner` or `?target=manager`; none: every message of the project. */
function targetOf(context: Context): GuidanceTarget | undefined {
  const task = context.req.query('task')
  const kind = context.req.query('target')
  if (task === undefined && kind === undefined) return undefined
  const parsed = v.safeParse(GuidanceTargetSchema, task === undefined ? { kind } : { kind: 'task', taskId: task })
  if (!parsed.success) throw new CommandsError('invalid', 'name a task (?task=<id>) or ?target=planner|manager')
  return parsed.output
}

export function registerGuidanceRoutes(app: Hono, { service, actor }: GuidanceApiOptions): Hono {
  app.get('/projects/:p/guidance', (c) => {
    try {
      return c.json({ guidance: service().list(c.req.param('p'), targetOf(c)) })
    } catch (error) {
      return failure(c, error)
    }
  })

  app.post('/projects/:p/guidance', async (c) => {
    try {
      const request = validated(IssueGuidanceRequestSchema, await body(c))
      const project = c.req.param('p')
      if (request.check === true) return c.json(await service().check(project, request, actor(c)))
      return c.json(await service().send(project, request, actor(c)), 202)
    } catch (error) {
      return failure(c, error)
    }
  })

  return app
}
