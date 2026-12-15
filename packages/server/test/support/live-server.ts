/** A server running the core module over live projects opened on state directories, for integration tests. */
import type { Project } from '@ratchet-ui/shared'
import { coreModule } from '../../src/api/core.ts'
import { type RunningServer, startServer } from '../../src/app.ts'
import { type LiveProject, type OpenProjectOptions, openLiveProject } from '../../src/live/project.ts'
import { projectId } from '../../src/ratchet/paths.ts'

export function projectRecord(repo: string, stateDir: string): Project {
  return {
    id: projectId(repo, stateDir),
    name: repo.slice(repo.lastIndexOf('/') + 1),
    repo,
    stateDir,
    workRoot: null,
    mode: 'observe',
    ratchet: { cli: null, schedule: null },
    scheduleUnit: null,
    addedAt: '2026-11-19T00:00:00.000Z',
  }
}

export interface LiveServer {
  server: RunningServer
  live: LiveProject
  project: Project
  close(): Promise<void>
}

export async function startLiveServer(
  repo: string,
  stateDir: string,
  options: OpenProjectOptions = {},
): Promise<LiveServer> {
  const project = projectRecord(repo, stateDir)
  const live = await openLiveProject(project, options)
  const server = await startServer({
    port: 0,
    modules: [coreModule()],
    projects: { get: (id) => (id === project.id ? live.context : null), list: () => [live.context] },
  })
  return {
    server,
    live,
    project,
    async close() {
      await server.close()
      live.close()
    },
  }
}
