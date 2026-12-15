/**
 * NOW-2 on the Now page itself: both lanes of "Needs you" render from the project's questions, and stay
 * when the page's clock moves on (issue r-for-you-lane-incomplete-and-cannot-be-answered, part 3: the page
 * handed the lanes a one-shot iterator, so the second lane never saw a question and the first lost its
 * cards at the next re-evaluation).
 */
import { render, screen, within } from '@testing-library/svelte'
import { flushSync } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { live } from '../../src/lib/live/client.svelte.ts'
import NowPage from '../../src/routes/now/NowPage.svelte'
import { question, T0, view } from '../fixtures/project-view.ts'
import { type FakeSocket, fakeServer } from '../live/fake-socket.ts'

let socket: FakeSocket

beforeEach(() => {
  vi.useFakeTimers({ now: T0 })
  vi.stubGlobal('fetch', async () => new Response('{"error":{"code":"not_found","message":"no"}}', { status: 404 }))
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

describe('Needs you on the Now page (NOW-2)', () => {
  it('shows the question for you and the technical issue, and keeps both as time passes', async () => {
    render(NowPage, { props: { params: { project: 'demo' } } })
    const sub = socket.take().find((m) => m.t === 'sub' && (m.topic as { k: string }).k === 'project') as { id: number }
    socket.deliver({
      t: 'snap',
      id: sub.id,
      rev: 1,
      data: view({
        questions: [
          question({ id: 'discovery:q1', kind: 'client-question', lane: 'you', summary: 'Which art style?' }),
          question({ id: 'E0007', kind: 'task-blocked', lane: 'operator', summary: 'A task is blocked.' }),
        ],
      }),
    })
    flushSync()

    const forYou = () => within(screen.getByTestId('lane-you'))
    expect(forYou().getByText('Which art style?')).toBeTruthy()
    // The technical lane is there, with its one open issue counted (collapsed by default, UX §5.2).
    const technical = screen.getByTestId('lane-technical')
    expect(technical.textContent).toContain('Technical issues')
    expect(technical.textContent).toContain('1')

    // The page re-evaluates the lanes every 30 s; the cards must still be there.
    await vi.advanceTimersByTimeAsync(61_000)
    flushSync()
    expect(forYou().getByText('Which art style?')).toBeTruthy()
    expect(screen.queryByText('No decisions needed')).toBeNull()
    expect(screen.getByTestId('lane-technical')).toBeTruthy()
  })

  it('NOW-3: a question another operator answered reads "Handled by … at …", with its spaces', () => {
    render(NowPage, { props: { params: { project: 'demo' } } })
    const sub = socket.take().find((m) => m.t === 'sub' && (m.topic as { k: string }).k === 'project') as { id: number }
    socket.deliver({
      t: 'snap',
      id: sub.id,
      rev: 1,
      data: view({
        questions: [
          question({
            id: 'E0009',
            lane: 'you',
            status: 'resolved',
            active: false,
            answer: 'Keep it.',
            resolvedAt: new Date(T0 - 60_000).toISOString(),
            resolvedBy: 'lead',
          }),
        ],
      }),
    })
    flushSync()
    const handled = screen.getByTestId('question-handled').textContent?.replace(/\s+/g, ' ').trim() ?? ''
    expect(handled).toMatch(/^Handled by lead at \d{1,2}[:.]\d{2}/)
  })

  it('a question Ratchet closed itself (a halt that ended, FL-19) reads "Handled by Ratchet itself"', () => {
    render(NowPage, { props: { params: { project: 'demo' } } })
    const sub = socket.take().find((m) => m.t === 'sub' && (m.topic as { k: string }).k === 'project') as { id: number }
    socket.deliver({
      t: 'snap',
      id: sub.id,
      rev: 1,
      data: view({
        questions: [
          question({
            id: 'E0010',
            lane: 'you',
            status: 'resolved',
            active: false,
            answer: 'The halt ended.',
            resolvedAt: new Date(T0 - 60_000).toISOString(),
            resolvedBy: 'ratchet',
          }),
        ],
      }),
    })
    flushSync()
    const handled = screen.getByTestId('question-handled').textContent?.replace(/\s+/g, ' ').trim() ?? ''
    expect(handled).toMatch(/^Handled by Ratchet itself at \d{1,2}[:.]\d{2}/)
  })
})
