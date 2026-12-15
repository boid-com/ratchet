import { render, screen } from '@testing-library/svelte'
import { flushSync } from 'svelte'
import { afterEach, describe, expect, it } from 'vitest'
import { runPill } from '../../src/lib/format/run.ts'
import { LiveClient } from '../../src/lib/live/client.svelte.ts'
import { shellProject } from '../../src/shell/project-model.ts'
import { question, runState, task, view } from '../fixtures/project-view.ts'
import { fakeServer } from './fake-socket.ts'
import UseProjectHarness from './UseProjectHarness.svelte'

const server = fakeServer()
const client = new LiveClient({ factory: server.factory, url: 'ws://x' })
afterEach(() => client.stop())

describe('useProject in components', () => {
  it('two views of the same project share one subscription and the last to leave unsubscribes (WP B2.3)', () => {
    client.start()
    const socket = server.last()
    socket.hello()
    const first = render(UseProjectHarness, { props: { client, id: 'demo' } })
    const second = render(UseProjectHarness, { props: { client, id: 'demo' } })
    const subs = socket.take().filter((m) => m.t === 'sub') as { id: number }[]
    expect(subs).toHaveLength(1)
    const subId = subs[0]?.id
    socket.deliver({ t: 'snap', id: subId, rev: 1, data: view({ tasks: [task({ id: 'T1' }), task({ id: 'T2' })] }) })
    flushSync()
    expect(screen.getAllByTestId('tasks').map((el) => el.textContent)).toEqual(['2', '2'])
    first.unmount()
    expect(socket.take()).toEqual([])
    second.unmount()
    expect(socket.take()).toEqual([{ t: 'unsub', id: subId }])
    expect(client.topicCount).toBe(0)
  })

  it('follows a changing project id', async () => {
    client.start()
    const socket = server.last()
    socket.hello()
    const view1 = render(UseProjectHarness, { props: { client, id: 'a' } })
    socket.take()
    await view1.rerender({ client, id: 'b' })
    const sent = socket.take()
    expect(sent).toContainEqual({ t: 'unsub', id: expect.any(Number) })
    expect(sent).toContainEqual({ t: 'sub', id: expect.any(Number), topic: { k: 'project', p: 'b' } })
    await view1.rerender({ client, id: null })
    expect(screen.getByTestId('status').textContent).toBe('none')
  })
})

describe('the shell model of a project', () => {
  it('shows the id until the store has read the project', () => {
    expect(shellProject('demo-1', null)).toEqual({
      id: 'demo-1',
      name: 'demo-1',
      mode: null,
      run: null,
      questionsForYou: 0,
      commandsWaiting: 0,
    })
  })

  it('counts open questions for you and words the run state', () => {
    client.start()
    const socket = server.last()
    socket.hello()
    const { store } = client.project('demo')
    const sub = socket.take().find((m) => m.t === 'sub') as { id: number }
    socket.deliver({
      t: 'snap',
      id: sub.id,
      rev: 1,
      data: view({
        runState: runState({ state: 'working', agents: 2 }),
        questions: [
          question({ id: 'E1', lane: 'you' }),
          question({ id: 'E2', lane: 'operator' }),
          question({ id: 'E3', lane: 'you', status: 'resolved' }),
        ],
      }),
    })
    const shell = shellProject('demo', store)
    expect(shell.name).toBe('demo-site')
    expect(shell.mode).toBe('operate')
    expect(shell.questionsForYou).toBe(1)
    expect(shell.run).toEqual({ tone: 'run', label: 'Working', detail: '2 agents', pulse: true })
  })
})

describe('run pill words (UX §2: state and reason in at most five words)', () => {
  it.each([
    [runState({ state: 'working', agents: 1 }), 'Working · 1 agent'],
    [runState({ state: 'idle', idleReason: 'nothing-eligible' }), 'Idle · nothing can start'],
    [runState({ state: 'idle', idleReason: 'planner-running' }), 'Idle · planning'],
    [runState({ state: 'paused' }), 'Paused'],
    [runState({ state: 'stopped' }), 'Stopped'],
    [runState({ state: 'stuck' }), 'Looks stuck'],
    [runState({ state: 'not-scheduled' }), 'Not scheduled'],
  ])('%o reads "%s"', (state, words) => {
    const pill = runPill(state)
    const text = pill.detail ? `${pill.label} · ${pill.detail}` : pill.label
    expect(text).toBe(words)
    expect(text.split(/\s+/).filter((w) => w !== '·').length).toBeLessThanOrEqual(5)
  })
})
