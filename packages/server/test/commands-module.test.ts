/**
 * The commands module inside a real server: an action posted over HTTP runs against a sandbox, and the
 * `commands` topic carries its life to a subscribed socket (WP D2, ACT-3, NOW-7).
 */
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PROTOCOL_PARAM, PROTOCOL_VERSION } from '@ratchet-ui/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { type RunningServer, startServer } from '../src/app.ts'
import { commandsModule, sandboxCacheHome } from '../src/commands/module.ts'
import { guidanceModule } from '../src/guidance/module.ts'
import { openLiveProject } from '../src/live/project.ts'
import type { ProjectContext } from '../src/module.ts'
import { createSandbox, type Sandbox, until } from './helpers/sandbox.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function projectContext(sandbox: Sandbox, mode: 'operate' | 'observe', schedule: string | null = null): ProjectContext {
  return {
    project: {
      id: sandbox.project.id,
      name: 'sandbox',
      repo: sandbox.repo,
      stateDir: sandbox.stateDir,
      workRoot: join(sandbox.dir, 'work'),
      mode,
      ratchet: { cli: null, schedule },
      scheduleUnit: null,
      addedAt: '2026-11-18T00:00:00.000Z',
    },
    mode,
    files: null as never,
    index: null as never,
  }
}

describe('commands module (WP D2)', () => {
  it('runs a posted action and streams its states on the commands topic', async () => {
    const sandbox = createSandbox()
    cleanups.push(() => sandbox.dispose())
    const context = projectContext(sandbox, 'operate')
    const module = commandsModule({ dataDir: join(sandbox.dir, 'data') })
    const server: RunningServer = await startServer({
      port: 0,
      user: 'tester',
      modules: [module],
      projects: { get: (id) => (id === context.project.id ? context : null), list: () => [context] },
    })
    cleanups.push(() => server.close())
    const socket = new WebSocket(`${server.url.replace('http', 'ws')}/ws?${PROTOCOL_PARAM}=${PROTOCOL_VERSION}`)
    cleanups.push(() => socket.close())
    const frames: Array<Record<string, unknown>> = []
    socket.on('message', (data) => frames.push(JSON.parse(String(data))))
    await new Promise((resolve) => socket.on('open', resolve))
    socket.send(JSON.stringify({ t: 'sub', id: 1, topic: { k: 'commands', p: context.project.id } }))
    await until(() => frames.some((f) => f.t === 'snap' && f.id === 1), 'the commands snapshot')

    const response = await fetch(`${server.url}/api/projects/${context.project.id}/commands`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ratchet-ui': '1' },
      body: JSON.stringify({ action: 'note.add', params: { text: 'from the interface' } }),
    })
    expect(response.status).toBe(202)
    const issued = (await response.json()) as { id: string; actor: string }
    expect(issued.actor).toBe('ui:tester')
    const states = () =>
      frames
        .filter((f) => f.t === 'delta')
        .flatMap((f) => f.changes as Array<{ id: string; value: { state: string } }>)
        .filter((c) => c.id === issued.id)
        .map((c) => c.value.state)
    await until(() => states().includes('done'), 'the note to be done on the topic')
    expect(states()[0]).toBe('queued')
    const notes = sandbox.ratchet(['notes', '--json']).json as { notes: Array<{ text: string; from: string }> }
    expect(notes.notes[0]).toMatchObject({ text: 'from the interface', from: 'ui:tester' })
  }, 30_000)

  it('SEC-2: an observe-only project gets no Ratchet process and a 403', async () => {
    const sandbox = createSandbox()
    cleanups.push(() => sandbox.dispose())
    const context = projectContext(sandbox, 'observe')
    const server = await startServer({
      port: 0,
      modules: [commandsModule({ dataDir: join(sandbox.dir, 'data') })],
      projects: { get: (id) => (id === context.project.id ? context : null), list: () => [context] },
    })
    cleanups.push(() => server.close())
    const before = sandbox.journal().length
    const response = await fetch(`${server.url}/api/projects/${context.project.id}/commands`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ratchet-ui': '1' },
      body: JSON.stringify({ action: 'run.pause', params: {} }),
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: { code: 'observe_only' } })
    const actions = (await (await fetch(`${server.url}/api/projects/${context.project.id}/actions`)).json()) as {
      actions: Array<{ available: boolean }>
    }
    expect(actions.actions.every((a) => !a.available)).toBe(true)
    expect(sandbox.journal().length).toBe(before)
  })

  it('ruling 41: a schedule on a release that reports no capabilities (da327fb) leaves every gated action unavailable', async () => {
    const sandbox = createSandbox()
    cleanups.push(() => sandbox.dispose())
    const actionsOf = async (schedule: string | null) => {
      const context = projectContext(sandbox, 'operate', schedule)
      const server = await startServer({
        port: 0,
        modules: [commandsModule({ dataDir: join(sandbox.dir, `data-${schedule === null ? 'vendored' : 'old'}`) })],
        projects: { get: (id) => (id === context.project.id ? context : null), list: () => [context] },
      })
      cleanups.push(() => server.close())
      const body = (await (await fetch(`${server.url}/api/projects/${context.project.id}/actions`)).json()) as {
        actions: Array<{ name: string; unavailableReason: string | null }>
      }
      return Object.fromEntries(body.actions.map((action) => [action.name, action.unavailableReason]))
    }
    // The commands run with the schedule's release, so its capabilities decide: none here, as release da327fb.
    const old = await actionsOf(fileURLToPath(new URL('./helpers/fake-ratchet.mjs', import.meta.url)))
    expect([old['task.hold'], old['task.tell'], old['task.priority'], old['note.add']]).toEqual([
      'missing-capability',
      'missing-capability',
      'missing-capability',
      null,
    ])
    // With no schedule and nothing registered, the vendored copy, which has them all.
    const vendored = await actionsOf(null)
    expect([vendored['task.hold'], vendored['task.tell'], vendored['task.priority']]).toEqual([null, null, null])
  }, 30_000)

  it('ruling 1: a sandbox keeps Ratchet’s cache inside itself; another project uses the user’s own', () => {
    expect(sandboxCacheHome({ repo: `${process.env.HOME}/.cache/ratchet-ui/sandboxes/demo/repo` })).toBe(
      `${process.env.HOME}/.cache/ratchet-ui/sandboxes/demo/cache`,
    )
    expect(sandboxCacheHome({ repo: '/home/someone/projects/game' })).toBeNull()
  })
})

describe('guidance routes (WP D6)', () => {
  it('checks without sending, sends through the queue, lists by task; refuses a trespass with the place it is', async () => {
    const sandbox = createSandbox()
    cleanups.push(() => sandbox.dispose())
    const added = sandbox.ratchet([
      'task',
      'add',
      '--id',
      'A',
      '--title',
      'A',
      '--goal',
      'g',
      '--check',
      'sh test/check.sh A',
    ])
    expect(added.code).toBe(0)
    const project = projectContext(sandbox, 'operate').project
    const live = await openLiveProject(project, { debounceMs: 20 })
    cleanups.push(() => live.close())
    const commands = commandsModule({ dataDir: join(sandbox.dir, 'data') })
    const server = await startServer({
      port: 0,
      user: 'tester',
      modules: [commands, guidanceModule(commands)],
      projects: { get: (id) => (id === project.id ? live.context : null), list: () => [live.context] },
    })
    cleanups.push(() => server.close())
    const url = `${server.url}/api/projects/${project.id}/guidance`
    const post = (body: unknown) =>
      fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ratchet-ui': '1' },
        body: JSON.stringify(body),
      })

    const check = await post({ target: { kind: 'task', taskId: 'A' }, text: `See ${sandbox.repo}/src`, check: true })
    expect(check.status).toBe(200)
    const checked = (await check.json()) as { state: string; lint: { spans: Array<{ start: number; end: number }> } }
    expect(checked.state).toBe('refused')
    expect(checked.lint.spans[0]).toEqual(expect.objectContaining({ start: 4, end: 4 + sandbox.repo.length }))
    expect(((await (await fetch(url)).json()) as { guidance: unknown[] }).guidance).toEqual([])

    const refused = await post({ target: { kind: 'task', taskId: 'A' }, text: `See ${sandbox.repo}/src` })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toMatchObject({
      error: { code: 'invalid', details: { lint: { refused: [expect.any(String)] } } },
    })

    const sent = await post({ target: { kind: 'task', taskId: 'A' }, text: 'Use the helper.' })
    expect(sent.status).toBe(202)
    const { id } = (await sent.json()) as { id: string }
    const listed = async () =>
      (
        (await (await fetch(`${url}?task=A`)).json()) as {
          guidance: Array<{ id: string; state: string; author: string }>
        }
      ).guidance
    const deadline = Date.now() + 20_000
    while ((await listed())[0]?.state !== 'pending' && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 100))
    expect(await listed()).toEqual([expect.objectContaining({ id, state: 'pending', author: 'ui:tester' })])
    expect(((await (await fetch(`${url}?task=B`)).json()) as { guidance: unknown[] }).guidance).toEqual([])
    expect((await fetch(`${url}?target=nobody`)).status).toBe(400)
  }, 60_000)
})
