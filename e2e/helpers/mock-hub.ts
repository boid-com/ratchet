/**
 * Stands in for the server's socket and REST routes in a browser test (Playwright `routeWebSocket`): the
 * page talks to this instead of the hub. Snapshots come from the given views; `delta()` pushes changes.
 */
import type { Page, WebSocketRoute } from '@playwright/test'
import type {
  ActionSpec,
  Change,
  Command,
  JournalEvent,
  ProjectListItem,
  ProjectView,
  RunEventsPage,
  WorkNode,
} from '../../packages/shared/src/index.ts'

export interface MockHub {
  /** Push changes to every subscriber of a project's topic. */
  delta(projectId: string, changes: Change[]): void
  /** Push commands to the `commands` topic of a project. */
  commands(projectId: string, commands: Command[]): void
  /** Append events to a project's journal topic. */
  events(projectId: string, events: JournalEvent[]): void
  /** Close the socket as the network would. */
  drop(): void
  /** What the page posted to the commands route. */
  readonly posted: { action: string; params: Record<string, unknown>; seen?: Record<string, unknown> }[]
}

interface Sub {
  ws: WebSocketRoute
  id: number
  kind: string
  project: string | null
  rev: number
}

export async function mockHub(
  page: Page,
  options: {
    views: Record<string, ProjectView>
    projects?: ProjectListItem[]
    actions?: ActionSpec[]
    /** Live steps for individual agents, keyed by the run identifier. */
    runs?: Record<string, RunEventsPage>
    reply?: (body: unknown) => Command
    /** A project's journal: the `journal` topic's snapshot and `GET …/journal` pages. */
    journal?: Record<string, JournalEvent[]>
    /** A project's work graph (`GET …/graph`); only the fields a test needs. */
    graph?: Record<string, (Partial<WorkNode> & { id: string; kind: string })[]>
    /** The stored commands `GET …/commands` lists (the Activity log after a reload). */
    commandList?: Record<string, Command[]>
  },
): Promise<MockHub> {
  const subs: Sub[] = []
  const sockets: WebSocketRoute[] = []
  const posted: MockHub['posted'] = []
  await page.routeWebSocket(/\/ws/, (ws) => {
    sockets.push(ws)
    ws.send(JSON.stringify({ t: 'hello', protocol: 1, serverTime: new Date().toISOString(), user: 'owner' }))
    ws.onMessage((raw) => {
      const message = JSON.parse(String(raw)) as {
        t: string
        id: number
        topic: { k: string; p?: string; run?: string }
      }
      if (message.t === 'unsub') {
        const at = subs.findIndex((s) => s.ws === ws && s.id === message.id)
        if (at >= 0) subs.splice(at, 1)
        return
      }
      if (message.t !== 'sub') return
      const sub: Sub = { ws, id: message.id, kind: message.topic.k, project: message.topic.p ?? null, rev: 1 }
      subs.push(sub)
      let data: unknown = null
      if (sub.kind === 'project' && sub.project && options.views[sub.project]) data = options.views[sub.project]
      else if (sub.kind === 'run' && message.topic.run) data = options.runs?.[message.topic.run] ?? null
      else if (sub.kind === 'projects') data = { projects: options.projects ?? [] }
      else if (sub.kind === 'commands') data = { commands: [] }
      else if (sub.kind === 'journal' && sub.project) {
        const all = options.journal?.[sub.project] ?? []
        data = { events: all.slice(-200), next: null, firstSeq: all[0]?.seq ?? null }
      }
      if (data === null)
        ws.send(JSON.stringify({ t: 'error', id: sub.id, code: 'not_found', message: 'No such project.' }))
      else ws.send(JSON.stringify({ t: 'snap', id: sub.id, rev: sub.rev, data }))
    })
  })
  await page.route('**/api/projects/*/graph', (route) => {
    const project = decodeURIComponent(new URL(route.request().url()).pathname.split('/')[3] ?? '')
    return route.fulfill({ json: { nodes: options.graph?.[project] ?? [] } })
  })
  await page.route('**/api/projects/*/actions', (route) => route.fulfill({ json: { actions: options.actions ?? [] } }))
  await page.route('**/api/projects/*/journal?*', (route) => {
    const url = new URL(route.request().url())
    const project = decodeURIComponent(url.pathname.split('/')[3] ?? '')
    const after = Number(url.searchParams.get('after') ?? 0)
    const limit = Number(url.searchParams.get('limit') ?? 1000)
    const all = options.journal?.[project] ?? []
    const events = all.filter((e) => e.seq > after).slice(0, limit)
    return route.fulfill({ json: { events, next: null, firstSeq: all[0]?.seq ?? null } })
  })
  await page.route('**/api/projects/*/commands?*', (route) => {
    const project = decodeURIComponent(new URL(route.request().url()).pathname.split('/')[3] ?? '')
    return route.fulfill({ json: { commands: options.commandList?.[project] ?? [] } })
  })
  await page.route('**/api/projects/*/commands', async (route) => {
    const body = route.request().postDataJSON() as MockHub['posted'][number]
    posted.push(body)
    const command = options.reply?.(body)
    if (!command) return route.fulfill({ status: 500, json: { error: { code: 'internal', message: 'no reply' } } })
    return route.fulfill({ json: command })
  })
  const push = (kind: string, projectId: string, changes: Change[]) => {
    for (const sub of subs) {
      if (sub.kind !== kind || sub.project !== projectId) continue
      sub.rev++
      sub.ws.send(JSON.stringify({ t: 'delta', id: sub.id, rev: sub.rev, changes }))
    }
  }
  return {
    posted,
    delta: (projectId, changes) => push('project', projectId, changes),
    events: (projectId, events) => {
      for (const sub of subs) {
        if (sub.kind === 'journal' && sub.project === projectId)
          sub.ws.send(JSON.stringify({ t: 'event', id: sub.id, events }))
      }
    },
    commands: (projectId, list) =>
      push(
        'commands',
        projectId,
        list.map((c) => ({ op: 'upsert', entity: 'command', id: c.id, value: c })),
      ),
    drop: () => {
      for (const ws of sockets) void ws.close({ code: 4000, reason: 'test drop' })
    },
  }
}
