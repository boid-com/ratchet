import type { TaskView } from '@ratchet-ui/shared'
import { render, screen } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import TaskTimeline from '../../src/routes/task/TaskTimeline.svelte'

/** TSK-7 on a large project: the task's events can be on any page of the journal. */
describe('task timeline paging (r-task-page-states-things-that-did-not-happen item 4)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  it("follows every page of each event type and keeps this task's events", async () => {
    const other = (seq: number) => ({
      seq,
      ts: '2026-11-18T09:00:00Z',
      type: 'task.status',
      taskId: 'T9',
      from: 'ready',
      to: 'running',
      reason: '',
    })
    const mine = {
      seq: 2001,
      ts: '2026-11-18T10:00:00Z',
      type: 'task.status',
      taskId: 'T1',
      from: 'ready',
      to: 'running',
      reason: '',
    }
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://x')
      const after = Number(url.searchParams.get('after'))
      const type = url.searchParams.get('type')
      const page =
        type !== 'task.status'
          ? { events: [], next: null, firstSeq: 1 }
          : after === 0
            ? { events: Array.from({ length: 1000 }, (_, i) => other(i + 1)), next: 1000, firstSeq: 1 }
            : after === 1000
              ? { events: [...Array.from({ length: 999 }, (_, i) => other(i + 1001)), mine], next: 2001, firstSeq: 1 }
              : { events: [], next: null, firstSeq: 1 }
      return new Response(JSON.stringify(page), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetch)
    const view = { task: { id: 'T1', updatedAt: null }, attempts: [], questions: [] } as unknown as TaskView
    render(TaskTimeline, { props: { view, projectId: 'p' } })
    await vi.waitFor(() => expect(screen.getAllByTestId('timeline-item')).toHaveLength(1))
    expect(screen.getByTestId('timeline-item').getAttribute('data-kind')).toBe('status')
    const statusCalls = fetch.mock.calls
      .map(([input]) => String(input))
      .filter((url) => url.includes('type=task.status'))
    expect(statusCalls).toHaveLength(3)
    // The route filters by task; operator actions, which can name several tasks, are read whole.
    for (const url of statusCalls) expect(url).toContain('task=T1')
    const actionCalls = fetch.mock.calls
      .map(([input]) => String(input))
      .filter((url) => url.includes('type=human.action'))
    for (const url of actionCalls) expect(url).not.toContain('task=')
  })
})
