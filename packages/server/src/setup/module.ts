/**
 * The New project wizard's routes (PRJ-4):
 *
 *   GET  /api/setup/inspect?path=…   what is at a folder, and whether the wizard can start there
 *   POST /api/setup                  { path } → { session }   start, or resume for the same folder
 *   GET  /api/setup/:id              { session }
 *   POST /api/setup/:id/:step        the step's input → { session } with the step's run
 *
 * A step whose command said no is answered 200 with that run (`ok: false`): it ran, and its reason is the
 * page's to show. Registering the finished project is the registry's `POST /api/projects`.
 */
import {
  errorBody,
  SETUP_STEPS,
  type SetupSessionResponse,
  SetupStartRequestSchema,
  type SetupStep,
  SetupStepInputSchemas,
} from '@ratchet-ui/shared'
import type { Context } from 'hono'
import * as v from 'valibot'
import type { ServerModule } from '../module.ts'
import { createRatchetCli, type RatchetCli, vendoredEntry } from '../ratchet/cli.ts'
import { inspectPath } from './inspect.ts'
import { SetupError, SetupService } from './service.ts'

export interface SetupModuleOptions {
  readonly dataDir: string
  /** `XDG_CACHE_HOME` for a folder's Ratchet processes (the commands module's sandbox rule). */
  readonly cacheHomeFor: (repo: string) => string | null
  /** The launcher (default: the vendored Ratchet). */
  readonly cli?: RatchetCli
  readonly env?: NodeJS.ProcessEnv
  /** The server's `--observe-only`: no project is set up from here (the wizard runs Ratchet commands). */
  readonly observeOnly?: boolean
}

const STATUS = { invalid: 400, not_found: 404, conflict: 409 } as const

function failure(c: Context, error: unknown) {
  if (error instanceof SetupError) return c.json(errorBody(error.code, error.message), STATUS[error.code])
  throw error
}

const isStep = (value: string): value is SetupStep => (SETUP_STEPS as readonly string[]).includes(value)

/** Why an observe-only server refuses the wizard's steps. */
const OBSERVE_ONLY = 'this server only watches its projects (it was started with --observe-only): it sets none up'

export function setupModule(options: SetupModuleOptions): ServerModule {
  const service = new SetupService({
    dataDir: options.dataDir,
    cli: options.cli ?? createRatchetCli({ entry: vendoredEntry(), ...(options.env ? { env: options.env } : {}) }),
    cacheHomeFor: options.cacheHomeFor,
    ...(options.env ? { env: options.env } : {}),
  })
  return {
    name: 'setup',
    routes(api) {
      api.get('/setup/inspect', async (c) => {
        const input = v.safeParse(SetupStartRequestSchema, { path: c.req.query('path') ?? '' })
        if (!input.success) return c.json(errorBody('invalid', input.issues[0]?.message ?? 'invalid path'), 400)
        return c.json(await inspectPath(input.output.path))
      })

      api.post('/setup', async (c) => {
        if (options.observeOnly) return c.json(errorBody('observe_only', OBSERVE_ONLY), 403)
        const input = v.safeParse(SetupStartRequestSchema, await c.req.json().catch(() => null))
        if (!input.success) return c.json(errorBody('invalid', input.issues[0]?.message ?? 'invalid request'), 400)
        try {
          const body: SetupSessionResponse = { session: await service.start(input.output.path) }
          return c.json(body, 201)
        } catch (error) {
          return failure(c, error)
        }
      })

      api.get('/setup/:id', (c) => {
        try {
          const body: SetupSessionResponse = { session: service.get(c.req.param('id')) }
          return c.json(body)
        } catch (error) {
          return failure(c, error)
        }
      })

      api.post('/setup/:id/:step', async (c) => {
        const step = c.req.param('step')
        if (options.observeOnly) return c.json(errorBody('observe_only', OBSERVE_ONLY), 403)
        if (!isStep(step)) return c.json(errorBody('not_found', `no step "${step}"`), 404)
        const input = v.safeParse(SetupStepInputSchemas[step], await c.req.json().catch(() => null))
        if (!input.success) return c.json(errorBody('invalid', input.issues[0]?.message ?? 'invalid request'), 400)
        try {
          const body: SetupSessionResponse = { session: await service.run(c.req.param('id'), step, input.output) }
          return c.json(body)
        } catch (error) {
          return failure(c, error)
        }
      })
    },
  }
}
