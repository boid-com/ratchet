import { render, screen } from '@testing-library/svelte'
import { flushSync } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { live } from '../../src/lib/live/client.svelte.ts'
import ActivityPage from '../../src/routes/activity/ActivityPage.svelte'
import { T0 } from '../fixtures/project-view.ts'
import { type FakeSocket, fakeServer } from '../live/fake-socket.ts'

/** UX-6 on Activity: offline before the journal arrived, and a journal the server could not read. */
let socket: FakeSocket

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: T0 })
  vi.stubGlobal('fetch', async (url: string) => {
    const body = url.includes('/actions') ? { actions: [] } : { commands: [] }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  const server = fakeServer()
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

function journalSub(): number {
  const sub = socket.take().find((m) => m.t === 'sub' && (m.topic as { k: string }).k === 'journal') as { id: number }
  return sub.id
}

describe('Activity states (UX-6)', () => {
  it('offline before the journal arrived says so instead of loading forever', () => {
    render(ActivityPage, { props: { params: { project: 'demo' } } })
    socket.drop()
    flushSync()
    expect(screen.getByTestId('error-state').textContent).toContain('connection to the server is down')
  })

  it('an unreadable journal is said in words, with the server’s message only under the technical details', () => {
    render(ActivityPage, { props: { params: { project: 'demo' } } })
    socket.deliver({ t: 'error', id: journalSub(), code: 'internal', message: 'EACCES: journal.jsonl' })
    flushSync()
    const state = screen.getByTestId('error-state')
    expect(state.textContent).toContain('The journal could not be read')
    const technical = state.querySelector('details')
    expect(technical?.textContent).toContain('EACCES: journal.jsonl')
    const primary = state.textContent?.replace(technical?.textContent ?? '', '') ?? ''
    expect(primary).not.toContain('EACCES')
  })
})
