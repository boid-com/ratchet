/**
 * Registering a project with a test's server, through the protocol's own route (`POST /api/projects`,
 * packages/shared/src/protocol.ts), and logging in when the server asks for it.
 */
import type { APIRequestContext } from '@playwright/test'
import type { UiServer } from './server.ts'

/** Headers every state-changing request carries (ARCHITECTURE §9.1). */
export const WRITE_HEADERS = { 'X-Ratchet-UI': '1', 'Content-Type': 'application/json' }

export interface ProjectInput {
  repo: string
  stateDir?: string
  mode?: 'observe' | 'operate'
  /** Where the project's DSH session logs are, before the runner's `DSH_HOME` (a fixture's `dsh-sessions/`). */
  sessionsRoots?: string[]
  /** The Ratchet release the project runs (its entry point): the standing's commands and steps follow it. */
  ratchet?: { entry: string }
}

/** Add a project by path through the registry; returns its id. */
export async function addProject(request: APIRequestContext, server: UiServer, input: ProjectInput): Promise<string> {
  const response = await request.post(`${server.url}/api/projects`, { headers: WRITE_HEADERS, data: input })
  const body = (await response.json()) as { project?: { id?: string }; id?: string }
  if (!response.ok()) throw new Error(`POST /api/projects answered ${response.status()}: ${JSON.stringify(body)}`)
  const id = body.project?.id ?? body.id
  if (typeof id !== 'string') throw new Error(`POST /api/projects returned no project id: ${JSON.stringify(body)}`)
  return id
}

/** Whether a route exists on this server (anything but 404). */
export async function serves(request: APIRequestContext, server: UiServer, path: string): Promise<boolean> {
  return (await request.get(`${server.url}${path}`)).status() !== 404
}

/** Log in with the server's token when `GET /api/me` says a login is required. */
export async function loginIfRequired(
  request: APIRequestContext,
  server: UiServer,
  token: string | null,
): Promise<void> {
  const me = await request.get(`${server.url}/api/me`)
  if (!me.ok()) throw new Error(`GET /api/me answered ${me.status()}`)
  if (((await me.json()) as { loginRequired?: boolean }).loginRequired !== true) return
  if (token === null) throw new Error('the server requires a login and no token was found')
  const r = await request.post(`${server.url}/api/login`, { headers: WRITE_HEADERS, data: { token } })
  if (!r.ok()) throw new Error(`POST /api/login answered ${r.status()}`)
}
