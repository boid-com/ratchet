import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Command, type Feedback, routeCommand } from '@ratchet-ui/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type ReviewServer, startReviewServer } from '../../../e2e/support/review-server.ts'
import { useSandboxes } from '../../../tools/sandbox/vitest.ts'
import { presentForReview } from './helpers/discovery-sandbox.ts'

const HEADERS = { 'x-ratchet-ui': '1', 'content-type': 'application/json' }

describe('feedback on a real sandbox with scripted agents (WP E6.2, E6.3)', () => {
  const sandbox = useSandboxes()
  let server: ReviewServer | null = null
  afterEach(async () => {
    await server?.close()
    server = null
  })

  async function api<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
    const response = await fetch(`${server?.server.url}/api/projects/${server?.id}${path}`, {
      method,
      headers: HEADERS,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: response.status, body: (await response.json()) as T }
  }

  /**
   * Route an item the way the page does: guidance for a task or the planner through the guidance service
   * (naming the item), anything else through the queue; report the command, wait for it to finish.
   */
  async function route(item: Feedback): Promise<Command> {
    const r = item.proposedRoute
    let commandId: string
    if (r.kind === 'task-guidance' || r.kind === 'planner-guidance') {
      const target = r.kind === 'task-guidance' ? { kind: 'task', taskId: r.taskId } : { kind: 'planner' }
      const sent = await api<{ commandId: string }>('POST', '/guidance', {
        target,
        text: item.message,
        feedbackId: item.id,
      })
      expect(sent.status, JSON.stringify(sent.body)).toBe(202)
      commandId = sent.body.commandId
    } else {
      const { action, params } = routeCommand(r, item.message)
      const issued = await api<Command>('POST', '/commands', { action, params })
      expect(issued.status, JSON.stringify(issued.body)).toBe(202)
      commandId = issued.body.id
    }
    const patched = await api<Feedback>('PATCH', `/feedback/${item.id}`, { route: item.proposedRoute, commandId })
    expect(patched.status, JSON.stringify(patched.body)).toBe(200)
    let done: Command | null = null
    await vi.waitFor(
      async () => {
        done = (await api<Command>('GET', `/commands/${commandId}`)).body
        expect(['done', 'failed', 'cancelled']).toContain(done.state)
      },
      { timeout: 30_000, interval: 100 },
    )
    return done as unknown as Command
  }

  it('task guidance reaches that task’s next brief and no other, and its hops fill in with times', async () => {
    const s = await sandbox({})
    await s.addTask('add')
    await s.addTask('mul')
    server = await startReviewServer({
      repo: s.repo,
      stateDir: s.stateDir,
      mode: 'operate',
      review: { previews: false },
    })

    const created = await api<Feedback>('POST', '/feedback', {
      anchor: { kind: 'task', taskId: 'add' },
      text: 'Keep add() to one line.',
    })
    expect(created.status).toBe(201)
    const item = created.body
    expect(item).toMatchObject({ state: 'received', proposedRoute: { kind: 'task-guidance', taskId: 'add' } })
    expect(item.hops.map((h) => h.hop)).toEqual(['received'])

    const command = await route(item)
    expect(command.state, JSON.stringify(command.result)).toBe('done')
    // Routing twice is refused.
    expect(
      (await api('PATCH', `/feedback/${item.id}`, { route: item.proposedRoute, commandId: command.id })).status,
    ).toBe(409)

    // The guidance service's record names the feedback item it came from (ARCHITECTURE §14).
    const guidance = await api<{ guidance: { feedbackId: string | null; commandId: string | null }[] }>(
      'GET',
      '/guidance?task=add',
    )
    expect(guidance.body.guidance).toEqual([expect.objectContaining({ feedbackId: item.id, commandId: command.id })])

    await s.tickToEnd()
    expect(s.task('add').status).toBe('accepted')
    const brief = (task: string) => readFileSync(join(s.stateDir, 'evidence', task, '1', 'brief.md'), 'utf8')
    expect(brief('add')).toContain(item.id)
    expect(brief('mul')).not.toContain(item.id)

    const accepted = (s.task('add').accepted as { commit: string }).commit
    await vi.waitFor(
      async () => {
        const [now] = (await api<{ items: Feedback[] }>('GET', '/feedback?task=add')).body.items
        expect(now?.hops.map((h) => h.hop)).toEqual(['received', 'routed', 'in-brief', 'accepted'])
        expect(now?.hops[2]).toMatchObject({ taskId: 'add', attempt: 1 })
        expect(now?.hops[3]).toMatchObject({ taskId: 'add', attempt: 1, commit: accepted })
        expect(now?.state).toBe('accepted')
        const times = now?.hops.map((h) => h.at) ?? []
        expect([...times].sort()).toEqual(times) // in order of time
      },
      { timeout: 30_000, interval: 200 },
    )
  }, 120_000)

  it('planner guidance appears in the next plan’s prompt', async () => {
    const s = await sandbox({ config: { roles: { planner: 'worker' } } })
    await s.addTask('add')
    server = await startReviewServer({
      repo: s.repo,
      stateDir: s.stateDir,
      mode: 'operate',
      review: { previews: false },
    })
    const item = (
      await api<Feedback>('POST', '/feedback', {
        anchor: { kind: 'requirement', requirementId: 'R01' },
        text: 'Plan for negative numbers too.',
      })
    ).body
    expect(item.proposedRoute).toEqual({ kind: 'planner-guidance', commit: null })
    // The scripted agent proposes no tasks as a planner; the plan still runs and its prompt is kept.
    const command = await route(item)
    expect(command.action).toBe('plan.guidance')
    expect(command.state, JSON.stringify(command.result)).toBe('done')
    await vi.waitFor(
      async () => {
        const [now] = (await api<{ items: Feedback[] }>('GET', '/feedback')).body.items
        expect(now?.hops.map((h) => h.hop)).toEqual(['received', 'routed', 'in-plan'])
        const plan = now?.hops[2]?.plan as number
        expect(readFileSync(join(s.stateDir, 'plans', String(plan), 'planner.prompt.md'), 'utf8')).toContain(item.id)
      },
      { timeout: 30_000, interval: 200 },
    )
  }, 120_000)

  it('a formal change request on a reviewed element is sent to Ratchet and reopens that review (ruling 21)', async () => {
    const s = await sandbox({})
    type View = { elements: { state: string }[] }
    const view = () => s.json<View>(['discovery', 'show'])
    const { presentation } = presentForReview(s)
    expect(view().elements[0]?.state).toBe('client-review')

    server = await startReviewServer({ repo: s.repo, stateDir: s.stateDir, mode: 'operate' })
    const { body: list } = await api<{ previews: { id: string; source: string; discovery: unknown }[] }>(
      'GET',
      '/previews',
    )
    const shown = list.previews.find((p) => p.source === 'discovery')
    expect(shown?.discovery).toEqual({ element: 'files', presentation })
    const { body: item } = await api<Feedback>('POST', '/feedback', {
      anchor: { kind: 'preview', previewId: shown?.id, commit: null, region: null, time: null },
      text: 'Show two files, not one.',
    })
    // Never proposed (ruling 21): the person chooses it, with its consequence stated on the page.
    expect(item.proposedRoute.kind).not.toBe('discovery-change')
    const route = { kind: 'discovery-change' as const, element: 'files', presentation }
    const { action, params } = routeCommand(route, item.message)
    const issued = await api<Command>('POST', '/commands', { action, params })
    expect(issued.status, JSON.stringify(issued.body)).toBe(202)
    expect((await api('PATCH', `/feedback/${item.id}`, { route, commandId: issued.body.id })).status).toBe(200)
    await vi.waitFor(
      async () => {
        const [now] = (await api<{ items: Feedback[] }>('GET', '/feedback')).body.items
        expect(now?.hops.map((h) => h.hop)).toEqual(['received', 'routed'])
        expect(now?.state).toBe('routed')
      },
      { timeout: 30_000, interval: 200 },
    )
    // Ratchet reopened the element's review with the words, which name the item.
    expect(view().elements[0]?.state).not.toBe('client-review')
    const reviewed = s.journal().filter((e) => e.type === 'discovery.reviewed')
    expect(reviewed.length).toBeGreaterThan(0)
    const feedbackFile = JSON.stringify(s.readState('discovery.json'))
    expect(feedbackFile).toContain(item.id)
  }, 120_000)

  it('refuses a feedback item about nothing that exists, and a route reported with another action’s command', async () => {
    const s = await sandbox({})
    await s.addTask('add')
    server = await startReviewServer({
      repo: s.repo,
      stateDir: s.stateDir,
      mode: 'operate',
      review: { previews: false },
    })
    expect((await api('POST', '/feedback', { anchor: { kind: 'task', taskId: 'nope' }, text: 'x' })).status).toBe(400)
    expect((await api('POST', '/feedback', { anchor: { kind: 'task', taskId: 'add' }, text: '  ' })).status).toBe(400)
    const item = (await api<Feedback>('POST', '/feedback', { anchor: { kind: 'task', taskId: 'add' }, text: 'x' })).body
    const other = await api<Command>('POST', '/commands', { action: 'lessons.add', params: { text: 'unrelated' } })
    const wrong = await api<{ error: { message: string } }>('PATCH', `/feedback/${item.id}`, {
      route: { kind: 'task-guidance', taskId: 'add' },
      commandId: other.body.id,
    })
    expect(wrong.status).toBe(400)
    expect(wrong.body.error.message).toMatch(/is lessons.add, not task.tell/)
    // A matching command name is insufficient. The command must carry the
    // actual note, and a refused association leaves the feedback routable.
    const unrelated = await api<Command>('POST', '/commands', {
      action: 'task.tell',
      params: { taskId: 'add', text: 'A different request' },
    })
    const badLink = await api('PATCH', `/feedback/${item.id}`, {
      route: { kind: 'task-guidance', taskId: 'add' },
      commandId: unrelated.body.id,
    })
    expect(badLink.status).toBe(400)
    const saved = (await api<{ items: Feedback[] }>('GET', '/feedback')).body.items.find(
      (entry) => entry.id === item.id,
    )
    expect(saved?.commandId).toBeNull()
    const missing = await fetch(`${server.server.url}/api/projects/${server.id}/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ anchor: { kind: 'task', taskId: 'add' }, text: 'x' }),
    })
    expect(missing.status).toBe(403) // no X-Ratchet-UI header
  }, 120_000)
})
