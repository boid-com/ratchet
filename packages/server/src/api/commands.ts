/**
 * REST routes for actions and commands (ARCHITECTURE §11). Thin over `CommandsService`: the catalogue is
 * the only way in (no route runs an arbitrary command), every body is validated against the shared
 * contract, and state-changing requests need the `X-Ratchet-UI: 1` header and a JSON body (§9.1).
 * The REST surface always attributes an action to the signed-in user with `via: ui`; only the operator
 * console (server-side) issues commands `via: console` (ruling 24).
 */
import { EditCommandRequestSchema, errorBody, IssueCommandRequestSchema } from '@ratchet-ui/shared'
import type { Context, Hono } from 'hono'
import * as v from 'valibot'
import { CommandsError, type CommandsService } from '../commands/service.ts'

export interface CommandsApiOptions {
  readonly service: CommandsService
  /** The actor of a request: `ui:<name>` (ruling 24). */
  actor(context: Context): string
}

export function failure(context: Context, error: unknown) {
  if (error instanceof CommandsError) {
    return context.json(errorBody(error.code, error.message, error.details), error.status as 400 | 403 | 404 | 409)
  }
  throw error
}

/** The JSON body of a state-changing request, or a refusal (§9.1: custom header and JSON content type). */
export async function body(context: Context): Promise<unknown> {
  if (context.req.header('x-ratchet-ui') !== '1') throw new CommandsError('forbidden', 'X-Ratchet-UI: 1 is required')
  if (!(context.req.header('content-type') ?? '').startsWith('application/json')) {
    throw new CommandsError('invalid', 'the body must be JSON')
  }
  try {
    return await context.req.json()
  } catch {
    throw new CommandsError('invalid', 'the body is not valid JSON')
  }
}

export function validated<T extends v.GenericSchema>(schema: T, value: unknown): v.InferOutput<T> {
  const result = v.safeParse(schema, value)
  if (!result.success) {
    const issues = result.issues.map((issue) => v.getDotPath(issue) ?? issue.message)
    throw new CommandsError('invalid', result.issues.map((issue) => issue.message).join('; '), issues)
  }
  return result.output
}

/** Register the routes on `api`, which the server mounts at `/api` (module.ts). */
export function registerCommandRoutes(app: Hono, { service, actor }: CommandsApiOptions): Hono {
  app.get('/projects/:p/actions', async (c) => {
    try {
      return c.json({ actions: await service.actions(c.req.param('p')) })
    } catch (error) {
      return failure(c, error)
    }
  })

  app.get('/projects/:p/commands', (c) => {
    const limit = Math.min(500, Math.max(1, Number(c.req.query('limit') ?? 100) || 100))
    return c.json({ commands: service.list(c.req.param('p'), limit) })
  })

  app.get('/projects/:p/commands/:id', (c) => {
    try {
      return c.json(service.get(c.req.param('p'), c.req.param('id')))
    } catch (error) {
      return failure(c, error)
    }
  })

  app.post('/projects/:p/commands', async (c) => {
    try {
      const request = validated(IssueCommandRequestSchema, await body(c))
      const command = await service.issue(c.req.param('p'), { ...request, via: 'ui' }, { actor: actor(c), via: 'ui' })
      return c.json(command, 202)
    } catch (error) {
      return failure(c, error)
    }
  })

  app.patch('/projects/:p/commands/:id', async (c) => {
    try {
      const request = validated(EditCommandRequestSchema, await body(c))
      return c.json(await service.edit(c.req.param('p'), c.req.param('id'), request.params))
    } catch (error) {
      return failure(c, error)
    }
  })

  app.delete('/projects/:p/commands/:id', async (c) => {
    try {
      if (c.req.header('x-ratchet-ui') !== '1') throw new CommandsError('forbidden', 'X-Ratchet-UI: 1 is required')
      return c.json(await service.cancel(c.req.param('p'), c.req.param('id')))
    } catch (error) {
      return failure(c, error)
    }
  })

  return app
}
