/**
 * The operator-console module (WP G3 = D8; ARCHITECTURE §11, §13): REST routes and the `console` topic.
 *
 *   GET  /api/projects/:p/console/sessions                        conversations, newest first
 *   POST /api/projects/:p/console/sessions                        { text } → a new conversation
 *   GET  /api/projects/:p/console/sessions/:s                     the conversation
 *   POST /api/projects/:p/console/sessions/:s/messages            { text }
 *   POST /api/projects/:p/console/sessions/:s/stop                stop the current answer
 *   POST /api/projects/:p/console/sessions/:s/proposals/:m/confirm   → the Command it became
 *   POST /api/projects/:p/console/sessions/:s/proposals/:m/dismiss
 *
 * State-changing requests need `X-Ratchet-UI: 1` (and a JSON body where there is one), like the commands
 * API. The actor is the signed-in user (`ui:<name>`).
 */
import { DatabaseSync } from 'node:sqlite'
import { type ConsoleModel, ConsoleSayRequestSchema, ERROR_STATUS, errorBody } from '@ratchet-ui/shared'
import type { Context, Hono } from 'hono'
import * as v from 'valibot'
import type { CommandsService } from '../commands/service.ts'
import type { ServerContext, ServerModule, TopicProvider } from '../module.ts'
import { ConsoleError, ConsoleService } from './service.ts'

export interface ConsoleModuleOptions {
  readonly dataDir: string
  /** The command queue, for confirmed proposals (the commands module's `service()`). */
  readonly commands: () => CommandsService | null
  readonly claude?: string
  readonly model?: ConsoleModel
  readonly idleMs?: number
  readonly env?: NodeJS.ProcessEnv
}

export interface ConsoleModule extends ServerModule {
  service(): ConsoleService | null
}

function failure(c: Context, error: unknown) {
  if (error instanceof ConsoleError)
    return c.json(errorBody(error.code, error.message), ERROR_STATUS[error.code] as 400 | 403 | 404 | 409 | 500)
  throw error
}

function guard(c: Context): void {
  if (c.req.header('x-ratchet-ui') !== '1') throw new ConsoleError('forbidden', 'X-Ratchet-UI: 1 is required')
}

async function sayBody(c: Context): Promise<string> {
  guard(c)
  if (!(c.req.header('content-type') ?? '').startsWith('application/json'))
    throw new ConsoleError('invalid', 'the body must be JSON')
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    throw new ConsoleError('invalid', 'the body is not valid JSON')
  }
  const parsed = v.safeParse(ConsoleSayRequestSchema, body)
  if (!parsed.success) throw new ConsoleError('invalid', parsed.issues.map((issue) => issue.message).join('; '))
  return parsed.output.text
}

export function consoleModule(options: ConsoleModuleOptions): ConsoleModule {
  let service: ConsoleService | null = null

  function ensure(server: ServerContext): ConsoleService {
    if (service !== null) return service
    let db = server.db
    if (db === null) {
      server.log('warn', 'console: no database configured; conversations are kept in memory')
      db = new DatabaseSync(':memory:')
    }
    service = new ConsoleService({
      db,
      dataDir: options.dataDir,
      server,
      commands: options.commands,
      ...(options.claude === undefined ? {} : { claude: options.claude }),
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.idleMs === undefined ? {} : { idleMs: options.idleMs }),
      ...(options.env === undefined ? {} : { env: options.env }),
    })
    return service
  }

  const topic: TopicProvider<'console'> = {
    kind: 'console',
    open(subscription, _options, sink) {
      if (service === null) {
        sink.error('internal', 'the console has not started')
        return { close() {} }
      }
      try {
        sink.snapshot(0, service.conversation(subscription.p, subscription.session))
      } catch (error) {
        sink.error('not_found', error instanceof Error ? error.message : String(error))
        return { close() {} }
      }
      const stop = service.subscribe(subscription.session, (event) => sink.events([event]))
      return { close: stop }
    },
  }

  return {
    name: 'console',
    topics: [topic],
    routes(api: Hono, server) {
      const actor = () => `ui:${server.user}`
      api.get('/projects/:p/console/sessions', (c) => c.json({ sessions: ensure(server).list(c.req.param('p')) }))
      api.post('/projects/:p/console/sessions', async (c) => {
        try {
          return c.json(ensure(server).create(c.req.param('p'), await sayBody(c), actor()), 202)
        } catch (error) {
          return failure(c, error)
        }
      })
      api.get('/projects/:p/console/sessions/:s', (c) => {
        try {
          return c.json(ensure(server).conversation(c.req.param('p'), c.req.param('s')))
        } catch (error) {
          return failure(c, error)
        }
      })
      api.post('/projects/:p/console/sessions/:s/messages', async (c) => {
        try {
          ensure(server).say(c.req.param('p'), c.req.param('s'), await sayBody(c), actor())
          return c.json({ ok: true }, 202)
        } catch (error) {
          return failure(c, error)
        }
      })
      api.post('/projects/:p/console/sessions/:s/stop', async (c) => {
        try {
          guard(c)
          await ensure(server).interrupt(c.req.param('p'), c.req.param('s'))
          return c.json({ ok: true })
        } catch (error) {
          return failure(c, error)
        }
      })
      api.post('/projects/:p/console/sessions/:s/proposals/:m/confirm', async (c) => {
        try {
          guard(c)
          return c.json(
            await ensure(server).confirm(c.req.param('p'), c.req.param('s'), c.req.param('m'), actor()),
            202,
          )
        } catch (error) {
          return failure(c, error)
        }
      })
      api.post('/projects/:p/console/sessions/:s/proposals/:m/dismiss', (c) => {
        try {
          guard(c)
          ensure(server).dismiss(c.req.param('p'), c.req.param('s'), c.req.param('m'), actor())
          return c.json({ ok: true })
        } catch (error) {
          return failure(c, error)
        }
      })
    },
    async start(server) {
      await ensure(server).start()
    },
    async stop() {
      await service?.stop()
    },
    service: () => service,
  }
}
