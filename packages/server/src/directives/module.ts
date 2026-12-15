/**
 * The directives module (WP G1; ARCHITECTURE §11): read routes for the standing decisions, the lessons, the
 * notes and the versions of the two directives. Reads only: in observe-only mode they work the same, and
 * every change goes through the action catalogue (`POST /api/projects/:p/commands`).
 *
 *   GET /api/projects/:p/directives                       both directives and the notes
 *   GET /api/projects/:p/directives/:kind/versions        versions newest first, and unseen journal changes
 *   GET /api/projects/:p/directives/:kind/versions/:n     one version with its text
 */
import { DatabaseSync } from 'node:sqlite'
import { DIRECTIVE_KINDS, type DirectiveKind, errorBody } from '@ratchet-ui/shared'
import type { Context } from 'hono'
import type { ProjectContext, ServerContext, ServerModule } from '../module.ts'
import { DirectivesService } from './service.ts'

export interface DirectivesModule extends ServerModule {
  /** The service once the module has started (tests). */
  service(): DirectivesService | null
}

const isKind = (value: string): value is DirectiveKind => (DIRECTIVE_KINDS as readonly string[]).includes(value)

export function directivesModule(): DirectivesModule {
  let service: DirectivesService | null = null
  let unsubscribe: (() => void) | null = null

  function ensure(server: ServerContext): DirectivesService {
    if (service !== null) return service
    let db = server.db
    if (db === null) {
      server.log('warn', 'directives: no database configured; versions are kept in memory until the server stops')
      db = new DatabaseSync(':memory:')
    }
    service = new DirectivesService({
      db,
      now: () => server.now(),
      log: (level, message) => server.log(level, message),
    })
    return service
  }

  /** The project and directive a request names, or the error answer. */
  function target(c: Context, server: ServerContext): { context: ProjectContext; kind: DirectiveKind } | Response {
    const context = server.project(c.req.param('p') ?? '')
    if (context === null) return c.json(errorBody('not_found', 'No such project.'), 404)
    const kind = c.req.param('kind') ?? ''
    if (!isKind(kind)) return c.json(errorBody('not_found', `No directive "${kind}".`), 404)
    return { context, kind }
  }

  return {
    name: 'directives',
    routes(api, server) {
      api.get('/projects/:p/directives', async (c) => {
        const context = server.project(c.req.param('p'))
        if (context === null) return c.json(errorBody('not_found', 'No such project.'), 404)
        return c.json(await ensure(server).snapshot(context))
      })
      api.get('/projects/:p/directives/:kind/versions', async (c) => {
        const found = target(c, server)
        if (found instanceof Response) return found
        return c.json(await ensure(server).versions(found.context, found.kind))
      })
      api.get('/projects/:p/directives/:kind/versions/:n', (c) => {
        const found = target(c, server)
        if (found instanceof Response) return found
        const n = Number(c.req.param('n'))
        const version = Number.isInteger(n) ? ensure(server).version(found.context, found.kind, n) : null
        if (version === null) return c.json(errorBody('not_found', 'No such version.'), 404)
        return c.json(version)
      })
    },
    start(server) {
      const directives = ensure(server)
      directives.watch(server.projects())
      unsubscribe = server.onProjectsChanged?.(() => directives.watch(server.projects())) ?? null
    },
    async stop() {
      unsubscribe?.()
      unsubscribe = null
      service?.stop()
      await service?.settled()
    },
    service: () => service,
  }
}
