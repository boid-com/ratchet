/**
 * The guidance module (ARCHITECTURE §14): the `guidance` routes and the service that follows each message
 * through the command queue and the journal. It sends through the commands module's queue.
 */
import { DatabaseSync } from 'node:sqlite'
import { registerGuidanceRoutes } from '../api/guidance.ts'
import type { CommandsModule } from '../commands/module.ts'
import type { ServerContext, ServerModule } from '../module.ts'
import { GuidanceService } from './service.ts'

export function guidanceModule(commands: CommandsModule): ServerModule {
  let service: GuidanceService | null = null
  let unfollow: (() => void) | undefined

  function ensure(server: ServerContext): GuidanceService {
    if (service !== null) return service
    const queue = commands.service()
    if (queue === null) throw new Error('guidance: the commands module must be registered before it')
    service = new GuidanceService({
      // The same database as the queue (an in-memory one when the server has none), so a row and its
      // command are kept together.
      db: server.db ?? new DatabaseSync(':memory:'),
      commands: queue,
      project: (id) => server.project(id),
      now: () => server.now(),
    })
    return service
  }

  return {
    name: 'guidance',
    routes(api, server) {
      registerGuidanceRoutes(api, { service: () => ensure(server), actor: () => `ui:${server.user}` })
    },
    start(server) {
      const guidance = ensure(server)
      guidance.start(server.projects())
      unfollow = server.onProjectsChanged?.(() => guidance.follow(server.projects()))
    },
    stop() {
      unfollow?.()
      service?.stop()
    },
  }
}
