/**
 * A server for lane E's end-to-end tests: the real server and built client with the core, commands, guidance
 * and review modules, and one project opened by lane A's live reader (its watcher drives updates) from a state
 * directory on disk — a generated one or a sandbox's (and, for moving between projects, more observed ones).
 * Binds 127.0.0.1 on free ports.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { coreModule } from '../../packages/server/src/api/core.ts'
import { type RunningServer, startServer } from '../../packages/server/src/app.ts'
import { commandsModule } from '../../packages/server/src/commands/module.ts'
import { guidanceModule } from '../../packages/server/src/guidance/module.ts'
import { openLiveProject } from '../../packages/server/src/live/project.ts'
import { projectId } from '../../packages/server/src/ratchet/paths.ts'
import { type ReviewModuleOptions, reviewModule } from '../../packages/server/src/review/module.ts'
import type { Project } from '../../packages/shared/src/index.ts'

export interface ReviewServer {
  server: RunningServer
  id: string
  /** The ids of the `others` projects, in order. */
  others: string[]
  close(): Promise<void>
}

export async function startReviewServer(options: {
  repo: string
  stateDir: string
  /** `operate` lets the page issue commands (to a sandbox only). Default `observe`. */
  mode?: Project['mode']
  /** Options of the review module; previews are on unless `dataDir` is set to null. */
  review?: Omit<ReviewModuleOptions, 'dataDir'> & { previews?: boolean }
  /** More projects on the same server, observed. */
  others?: { repo: string; stateDir: string }[]
}): Promise<ReviewServer> {
  const projectOf = (where: { repo: string; stateDir: string }, mode: Project['mode']): Project => ({
    id: projectId(where.repo, where.stateDir),
    name: basename(where.repo),
    repo: where.repo,
    stateDir: where.stateDir,
    workRoot: null,
    mode,
    ratchet: { cli: null, schedule: null },
    scheduleUnit: null,
    addedAt: new Date().toISOString(),
  })
  const project = projectOf(options, options.mode ?? 'observe')
  const live = await openLiveProject(project)
  const others = await Promise.all((options.others ?? []).map((where) => openLiveProject(projectOf(where, 'observe'))))
  const contexts = [live.context, ...others.map((other) => other.context)]
  const dataDir = mkdtempSync(join(tmpdir(), 'ratchet-ui-e2e-data-'))
  const { previews = true, ...review } = options.review ?? {}
  const commands = commandsModule({ dataDir })
  const server = await startServer({
    host: '127.0.0.1',
    port: 0,
    modules: [
      coreModule(),
      commands,
      guidanceModule(commands),
      reviewModule({ ...review, ...(previews ? { dataDir } : {}) }),
    ],
    projects: { get: (id) => contexts.find((context) => context.project.id === id) ?? null, list: () => contexts },
  })
  return {
    server,
    id: project.id,
    others: others.map((other) => other.context.project.id),
    async close() {
      await server.close()
      live.close()
      for (const other of others) other.close()
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}
