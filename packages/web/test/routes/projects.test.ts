import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { flushSync } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { live } from '../../src/lib/live/client.svelte.ts'
import ProjectsPage from '../../src/routes/projects/ProjectsPage.svelte'
import { iso, listItem, project, runState, T0 } from '../fixtures/project-view.ts'
import { type FakeSocket, fakeServer } from '../live/fake-socket.ts'

let server: ReturnType<typeof fakeServer>
let socket: FakeSocket

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: T0 })
  // The page asks who it serves (`GET /api/me`); a test that answers other calls stubs `fetch` itself.
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => json({ user: 'owner', loginRequired: false, authenticated: true, observeOnly: false })),
  )
  server = fakeServer()
  live.socket.configure({ factory: server.factory, url: 'ws://test' })
  live.start()
  socket = server.last()
  socket.hello()
})
afterEach(() => {
  live.stop()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function subId(): number {
  const sub = socket.take().find((m) => m.t === 'sub' && (m.topic as { k: string }).k === 'projects') as { id: number }
  return sub.id
}

const platformer = listItem({
  project: project({
    id: 'sample-a1b2c3d4',
    name: 'sample-workspace',
    repo: '/home/operator/projects/sample-workspace',
    mode: 'observe',
  }),
  runState: runState({ state: 'working', agents: 2 }),
  questionsForYou: 1,
  lastAcceptedAt: iso(-25 * 60_000),
})
const site = listItem({
  project: project({ id: 'demo-site-1', name: 'demo-site' }),
  runState: runState({ state: 'idle', idleReason: 'nothing-eligible' }),
})

describe('Projects page (PRJ-1)', () => {
  it('lists each project with name, path, mode, run state, questions for you and last finished work', () => {
    render(ProjectsPage, { props: { params: {} } })
    socket.deliver({ t: 'snap', id: subId(), rev: 1, data: { projects: [site, platformer] } })
    flushSync()
    const table = screen.getByRole('table', { name: 'Projects' })
    const rows = within(table).getAllByRole('row').slice(1)
    expect(rows.map((r) => r.getAttribute('data-key'))).toEqual(['demo-site-1', 'sample-a1b2c3d4'])
    const row = rows[1] as HTMLElement
    expect(row.textContent).toContain('sample-workspace')
    expect(row.textContent).toContain('/home/operator/projects/sample-workspace')
    expect(row.textContent).toContain('Observe-only')
    expect(row.textContent?.replace(/\s+/g, ' ')).toContain('Working · 2 agents')
    // Ruling 40: the count says whole what it holds (questions, held tasks, set-aside commits).
    expect(within(row).getByLabelText('1 question for you').textContent).toBe('1')
    expect(row.textContent).toContain('25 min ago')
    expect(within(rows[0] as HTMLElement).getByText('nothing yet')).toBeTruthy()
  })

  it('changes live when a project starts working', () => {
    render(ProjectsPage, { props: { params: {} } })
    const id = subId()
    socket.deliver({ t: 'snap', id, rev: 1, data: { projects: [site] } })
    flushSync()
    socket.deliver({
      t: 'delta',
      id,
      rev: 2,
      changes: [
        {
          op: 'upsert',
          entity: 'project',
          id: 'demo-site-1',
          value: { ...site, runState: runState({ state: 'working', agents: 1 }) },
        },
      ],
    })
    flushSync()
    expect(screen.getByTestId('projects-table').textContent?.replace(/\s+/g, ' ')).toContain('Working · 1 agent')
  })
})

describe('PRJ-1 states (WP B3.3)', () => {
  it('loading shows a skeleton shaped like the list', () => {
    render(ProjectsPage, { props: { params: {} } })
    expect(screen.getByRole('status', { name: 'Loading the projects' })).toBeTruthy()
  })

  it('empty explains what a project is and offers to add one', () => {
    render(ProjectsPage, { props: { params: {} } })
    socket.deliver({ t: 'snap', id: subId(), rev: 1, data: { projects: [] } })
    flushSync()
    expect(screen.getByTestId('projects-empty').textContent).toContain('A Ratchet project is a git repository')
    expect(screen.getByRole('button', { name: 'Add project' })).toBeTruthy()
  })

  it('an error says what failed and what to do', () => {
    render(ProjectsPage, { props: { params: {} } })
    socket.deliver({ t: 'error', id: subId(), code: 'internal', message: 'The registry cannot be opened.' })
    flushSync()
    expect(screen.getByTestId('error-state').textContent).toContain('The registry cannot be opened.')
  })

  it('offline before anything arrived says so instead of loading forever', () => {
    render(ProjectsPage, { props: { params: {} } })
    socket.drop()
    flushSync()
    expect(screen.getByTestId('error-state').textContent).toContain('connection to the server is down')
  })

  it('offline after the list arrived keeps showing it', () => {
    render(ProjectsPage, { props: { params: {} } })
    socket.deliver({ t: 'snap', id: subId(), rev: 1, data: { projects: [site] } })
    socket.drop()
    flushSync()
    expect(screen.getByTestId('projects-table').textContent).toContain('demo-site')
  })
})

describe('adding and removing (PRJ-2, PRJ-3, PRJ-5; WP B3.2)', () => {
  it('lists the candidates found on this machine and adds the chosen one as observe-only by default', async () => {
    const requests: { method: string; url: string; body: unknown; headers: Record<string, string> }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        requests.push({
          method: init.method ?? 'GET',
          url,
          body: init.body ? JSON.parse(String(init.body)) : null,
          headers: (init.headers ?? {}) as Record<string, string>,
        })
        if (url === '/api/projects/candidates') {
          return json({
            candidates: [
              {
                repo: '/home/operator/projects/sample-workspace',
                stateDir: '/home/operator/projects/sample-workspace/.ratchet',
                found: [{ how: 'timer-unit', evidence: 'ratchet-tick-sample-workspace-a1b2c3d4.timer' }],
                id: 'sample-a1b2c3d4',
                registered: false,
              },
            ],
          })
        }
        return json(
          listItem({ project: project({ id: 'sample-a1b2c3d4', name: 'sample-workspace', mode: 'observe' }) }),
        )
      }),
    )
    render(ProjectsPage, { props: { params: {} } })
    socket.deliver({ t: 'snap', id: subId(), rev: 1, data: { projects: [] } })
    flushSync()
    await fireEvent.click(screen.getByRole('button', { name: 'Add project' }))
    const candidate = await screen.findByTestId('candidate-sample-a1b2c3d4')
    expect(candidate.textContent).toContain('a Ratchet schedule (ratchet-tick-sample-workspace-a1b2c3d4.timer)')
    await fireEvent.click(candidate)
    expect((screen.getByTestId('add-project-repo') as HTMLInputElement).value).toBe(
      '/home/operator/projects/sample-workspace',
    )
    expect(
      (within(screen.getByTestId('add-project-mode')).getByLabelText(/Observe only/) as HTMLInputElement).checked,
    ).toBe(true)
    await fireEvent.click(screen.getByTestId('add-project-submit'))
    await vi.waitFor(() => expect(requests.some((r) => r.method === 'POST')).toBe(true))
    const post = requests.find((r) => r.method === 'POST')
    expect(post?.url).toBe('/api/projects')
    expect(post?.body).toEqual({ repo: '/home/operator/projects/sample-workspace', mode: 'observe' })
    expect(post?.headers['x-ratchet-ui']).toBe('1')
  })

  it('says why adding failed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/projects/candidates'
          ? json({ candidates: [] })
          : json({ error: { code: 'invalid', message: 'No .ratchet/config.json under /tmp/nothing.' } }, 400),
      ),
    )
    render(ProjectsPage, { props: { params: {} } })
    socket.deliver({ t: 'snap', id: subId(), rev: 1, data: { projects: [] } })
    flushSync()
    await fireEvent.click(screen.getByRole('button', { name: 'Add project' }))
    await fireEvent.input(screen.getByTestId('add-project-repo'), { target: { value: '/tmp/nothing' } })
    await fireEvent.click(screen.getByTestId('add-project-submit'))
    await vi.waitFor(() => expect(screen.getByRole('alert').textContent).toContain('No .ratchet/config.json'))
  })

  it('removing asks first, says the files stay untouched, and calls DELETE only on confirmation', async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetch)
    // The page asks once who it serves (`GET /api/me`, for `--observe-only`); every other call is the removal's.
    const sent = () => fetch.mock.calls.filter(([url]) => url !== '/api/me')
    render(ProjectsPage, { props: { params: {} } })
    socket.deliver({ t: 'snap', id: subId(), rev: 1, data: { projects: [platformer] } })
    flushSync()
    await fireEvent.click(screen.getByRole('button', { name: 'Actions for sample-workspace' }))
    await fireEvent.click(await screen.findByRole('menuitem', { name: /Remove from this list/ }))
    expect(screen.getByTestId('confirm-consequence').textContent).toContain('Nothing in the repository')
    expect(sent()).toEqual([])
    await fireEvent.click(screen.getByTestId('confirm-button'))
    await vi.waitFor(() => expect(sent()).toHaveLength(1))
    expect(sent()[0]).toEqual(['/api/projects/sample-a1b2c3d4', expect.objectContaining({ method: 'DELETE' })])
  })
})

describe('a server started with --observe-only (lane I, SERVE): nothing offers to operate a project', () => {
  function serve(observeOnly: boolean) {
    const posts: unknown[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        if (url === '/api/me') return json({ user: 'owner', loginRequired: true, authenticated: true, observeOnly })
        if (url === '/api/projects/candidates') return json({ candidates: [] })
        posts.push(init.body ? JSON.parse(String(init.body)) : null)
        return json(listItem({ project: project({ id: 'new-1', name: 'new', mode: 'observe' }) }), 201)
      }),
    )
    render(ProjectsPage, { props: { params: {} } })
    socket.deliver({ t: 'snap', id: subId(), rev: 1, data: { projects: [site, platformer] } })
    flushSync()
    return posts
  }
  const menuItems = async (name: string) => {
    await fireEvent.click(screen.getByRole('button', { name: `Actions for ${name}` }))
    const items = (await screen.findAllByRole('menuitem')).map((item) => item.textContent?.trim() ?? '')
    await fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    return items
  }

  it('says the server only watches, offers no New project and no way to operate, and adds observe-only', async () => {
    const posts = serve(true)
    expect((await screen.findByTestId('projects-observe-only')).textContent).toContain('--observe-only')
    expect(screen.queryByTestId('new-project-open')).toBeNull()
    expect((await menuItems('sample-workspace')).join(' | ')).not.toMatch(/Allow it to run commands/)
    expect((await menuItems('sample-workspace')).join(' | ')).toMatch(/Remove from this list/)
    await fireEvent.click(screen.getByRole('button', { name: 'Add project' }))
    expect((await screen.findByTestId('add-project-observe-only')).textContent).toContain('observe-only')
    expect(screen.queryByTestId('add-project-mode')).toBeNull()
    await fireEvent.input(screen.getByTestId('add-project-repo'), { target: { value: '/srv/run' } })
    await fireEvent.click(screen.getByTestId('add-project-submit'))
    await vi.waitFor(() => expect(posts).toEqual([{ repo: '/srv/run', mode: 'observe' }]))
  })

  it('a server without it offers them as before', async () => {
    serve(false)
    expect(await screen.findByTestId('new-project-open')).toBeTruthy()
    await vi.waitFor(async () =>
      expect((await menuItems('sample-workspace')).join(' | ')).toMatch(/Allow it to run commands/),
    )
    expect(screen.queryByTestId('projects-observe-only')).toBeNull()
  })
})
