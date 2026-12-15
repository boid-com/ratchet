/**
 * The commands module: the durable queue, the action catalogue's REST routes and the `commands` topic,
 * plugged into the server through `ServerModule` (module.ts).
 *
 * Each operate-mode project runs its commands with its one Ratchet (ruling 41, `ratchetOf`): the entry its schedule
 * runs the cycles with, else the one registered for it, else, only with neither, the vendored copy. So the
 * release the page describes is the one its buttons run, and every action is gated on that release's
 * capabilities. The actor of every action is `ui:<user>` (ruling 24).
 */
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Change, Command, Project } from '@ratchet-ui/shared'
import { registerCommandRoutes } from '../api/commands.ts'
import type { ProjectContext, ServerContext, ServerModule, TopicProvider } from '../module.ts'
import { createRatchetCli, type RatchetCli, type RatchetProject } from '../ratchet/cli.ts'
import { ratchetOf } from '../ratchet/command-line.ts'
import { FIRST_REVISION } from '../revisions.ts'
import { isSandbox } from './sandbox.ts'
import { CommandsService } from './service.ts'

export interface CommandsModuleOptions {
  /** The server's data directory (files for `--file` options go under `commands/` there). */
  readonly dataDir: string
  /** `XDG_CACHE_HOME` for a project's Ratchet processes (ruling 1); default: see `sandboxCacheHome`. */
  readonly cacheHomeFor?: (project: Project) => string | null
  /** Builds the launcher for an entry point; tests pass a fake. */
  readonly cliFor?: (entry: string) => RatchetCli
  readonly lockWaitSeconds?: number
  /**
   * Whether the schedule of a project may be started or stopped (SET-4). Default: not for a sandbox (CLAUDE.md
   * rule 3). Only a test that gives the project's Ratchet a stand-in `systemctl` and home says yes.
   */
  readonly scheduleAllowed?: (project: RatchetProject) => boolean
}

/**
 * A sandbox project (one under `~/.cache/ratchet-ui/` or the temporary directory) keeps Ratchet's cache
 * beside its repository, inside the sandbox (ruling 1). Any other project uses the user's own cache.
 */
export function sandboxCacheHome(project: Pick<Project, 'repo'>): string | null {
  return isSandbox(project) ? join(dirname(project.repo), 'cache') : null
}

export interface CommandsModule extends ServerModule {
  /** The queue, once the module is started (for the operator console and tests). */
  service(): CommandsService | null
}

export function commandsModule(options: CommandsModuleOptions): CommandsModule {
  const clis = new Map<string, RatchetCli>()
  const cliFor = options.cliFor ?? ((entry: string) => createRatchetCli({ entry }))
  const cacheHomeFor = options.cacheHomeFor ?? sandboxCacheHome
  let service: CommandsService | null = null
  /** Per project: the topic's revision and the subscribers' delta callbacks. */
  const revisions = new Map<string, number>()
  const subscribers = new Map<string, Set<(rev: number, changes: Change[]) => void>>()

  const launcher = (entry: string): RatchetCli => {
    let cli = clis.get(entry)
    if (cli === undefined) {
      cli = cliFor(entry)
      clis.set(entry, cli)
    }
    return cli
  }
  /**
   * Ruling 41: the project's one Ratchet, the same the page describes: its schedule's, else the registered one, else
   * (an operate project with neither) the vendored copy. An observe-only project with neither has none, and the
   * service runs nothing for it; reaching here for one is a fault.
   */
  const commandsEntry = (server: ServerContext, projectId: string): string => {
    const context = server.project(projectId)
    const entry = context === null ? null : ratchetOf({ ...context.project, mode: context.mode }).entry
    if (entry === null) throw new Error(`project ${projectId} has no Ratchet to run commands with`)
    return entry
  }

  const toRatchet = (context: ProjectContext): RatchetProject => ({
    id: context.project.id,
    repo: context.project.repo,
    stateDir: context.project.stateDir,
    mode: context.mode,
    // The registry's record decides (STEERING 00:10); a project without the setting falls back to the path rule.
    cacheHome: context.ratchet?.cacheHome ?? cacheHomeFor(context.project),
    ...(context.ratchet ? { env: context.ratchet.env } : {}),
  })

  function ensure(server: ServerContext): CommandsService {
    if (service !== null) return service
    let db = server.db
    if (db === null) {
      server.log(
        'warn',
        'commands: no database configured; the command queue is kept in memory and will not survive a restart',
      )
      db = new DatabaseSync(':memory:')
    }
    service = new CommandsService({
      db,
      projects: (id) => {
        const context = server.project(id)
        return context === null ? null : toRatchet(context)
      },
      cli: (project) => launcher(commandsEntry(server, project.id)),
      dataDir: options.dataDir,
      now: () => server.now(),
      ...(options.scheduleAllowed === undefined ? {} : { scheduleAllowed: options.scheduleAllowed }),
      ...(options.lockWaitSeconds === undefined ? {} : { lockWaitSeconds: options.lockWaitSeconds }),
    })
    service.onChange((command: Command) => {
      const rev = (revisions.get(command.projectId) ?? FIRST_REVISION) + 1
      revisions.set(command.projectId, rev)
      const changes: Change[] = [{ op: 'upsert', entity: 'command', id: command.id, value: command }]
      for (const deliver of subscribers.get(command.projectId) ?? []) deliver(rev, changes)
    })
    return service
  }

  let context: ServerContext | null = null
  const topic: TopicProvider<'commands'> = {
    kind: 'commands',
    open(subscription, { since }, sink) {
      if (context === null) {
        sink.error('internal', 'the commands module has not started')
        return { close() {} }
      }
      const queue = ensure(context)
      const project = subscription.p
      const rev = revisions.get(project) ?? FIRST_REVISION
      if (since !== rev) sink.snapshot(rev, { commands: queue.list(project) })
      const deliver = (next: number, changes: Change[]) => sink.delta(next, changes)
      const set = subscribers.get(project) ?? new Set()
      set.add(deliver)
      subscribers.set(project, set)
      return {
        close() {
          set.delete(deliver)
        },
      }
    },
  }

  return {
    name: 'commands',
    topics: [topic],
    routes(api, server) {
      registerCommandRoutes(api, { service: ensure(server), actor: () => `ui:${server.user}` })
    },
    async start(server) {
      context = server
      await ensure(server).start()
    },
    async stop() {
      await service?.stop()
    },
    service: () => service,
  }
}
