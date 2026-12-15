/**
 * The registry's routes (PRODUCT PRJ-1…3, PRJ-5; ARCHITECTURE §11): candidates on the host, add by path,
 * change mode or name, remove. Must be registered before the core module, whose `/projects/:p` would
 * otherwise also match `/projects/candidates`.
 */
import {
  AddProjectRequestSchema,
  type CandidatesResponse,
  errorBody,
  PatchProjectRequestSchema,
  type Prefs,
  PrefsSchema,
  type ProjectRecordResponse,
} from '@ratchet-ui/shared'
import type { Context } from 'hono'
import * as v from 'valibot'
import type { ServerModule } from '../module.ts'
import { type CandidateSources, findCandidates } from '../registry/candidates.ts'
import { type Registry, RegistryError } from '../registry/registry.ts'

const STATUS = { invalid: 400, not_found: 404, conflict: 409, observe_only: 403 } as const

function failure(c: Context, error: unknown) {
  if (error instanceof RegistryError) return c.json(errorBody(error.code, error.message), STATUS[error.code])
  throw error
}

export function registryModule(registry: Registry, sources: CandidateSources = {}): ServerModule {
  return {
    name: 'registry',
    routes(api) {
      api.get('/projects/candidates', (c) => {
        const registered = new Set(registry.stored().map(({ project }) => project.id))
        const body: CandidatesResponse = { candidates: findCandidates({ ...sources, registered }) }
        return c.json(body)
      })

      api.post('/projects', async (c) => {
        const input = v.safeParse(AddProjectRequestSchema, await c.req.json().catch(() => null))
        if (!input.success) return c.json(errorBody('invalid', input.issues[0]?.message ?? 'invalid request'), 400)
        try {
          const body: ProjectRecordResponse = { project: await registry.add(input.output) }
          return c.json(body, 201)
        } catch (error) {
          return failure(c, error)
        }
      })

      api.patch('/projects/:p', async (c) => {
        const input = v.safeParse(PatchProjectRequestSchema, await c.req.json().catch(() => null))
        if (!input.success) return c.json(errorBody('invalid', input.issues[0]?.message ?? 'invalid request'), 400)
        try {
          const body: ProjectRecordResponse = { project: registry.patch(c.req.param('p'), input.output) }
          return c.json(body)
        } catch (error) {
          return failure(c, error)
        }
      })

      api.get('/prefs', (c) => {
        const body: Prefs = { technicalAlerts: registry.prefs().technical }
        return c.json(body)
      })

      api.put('/prefs', async (c) => {
        const input = v.safeParse(PrefsSchema, await c.req.json().catch(() => null))
        if (!input.success) return c.json(errorBody('invalid', input.issues[0]?.message ?? 'invalid request'), 400)
        const saved = await registry.setPrefs({ technical: input.output.technicalAlerts })
        const body: Prefs = { technicalAlerts: saved.technical }
        return c.json(body)
      })

      api.delete('/projects/:p', (c) => {
        if (!registry.remove(c.req.param('p'))) return c.json(errorBody('not_found', 'no such project'), 404)
        return c.body(null, 204)
      })
    },
  }
}
