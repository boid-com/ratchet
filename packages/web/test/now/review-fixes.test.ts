import type { Activity } from '@ratchet-ui/shared'
import { fireEvent, render, screen } from '@testing-library/svelte'
import { flushSync } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatDollars, formatWhen } from '../../src/lib/format/time.ts'
import type { ActionsState } from '../../src/lib/live/actions.svelte.ts'
import { LiveClient } from '../../src/lib/live/client.svelte.ts'
import { commands } from '../../src/lib/live/commands.svelte.ts'
import QuestionCard from '../../src/routes/now/QuestionCard.svelte'
import RightNow from '../../src/routes/now/RightNow.svelte'
import { activity, iso, question, runState, T0, task } from '../fixtures/project-view.ts'
import { fakeServer } from '../live/fake-socket.ts'

const answerSpec = {
  name: 'question.answer' as const,
  label: 'Answer',
  lock: 'lock' as const,
  capability: null,
  consequence: 'Records your answer.',
  confirm: false,
  available: true,
  unavailableReason: null,
}
const actions: ActionsState = {
  catalogue: { 'question.answer': answerSpec },
  problem: null,
  available: (name) => (name === 'question.answer' ? answerSpec : null),
}

afterEach(() => vi.useRealTimers())

describe('times say their day when it is not today (PRODUCT §7.9)', () => {
  const now = Date.UTC(2026, 10, 19, 3, 0, 0) // 10:00 in UTC+7
  const zone = { timeZone: 'Asia/Ho_Chi_Minh' }
  it.each([
    ['today', Date.UTC(2026, 10, 19, 1, 5, 0), '08:05'],
    ['yesterday', Date.UTC(2026, 10, 18, 16, 53, 0), 'yesterday 23:53'],
    ['earlier', Date.UTC(2026, 10, 17, 9, 0, 0), '17 Nov 16:00'],
  ])('a time of %s reads "%s"', (_when, ms, words) => {
    expect(formatWhen(ms, now, zone)).toBe(words)
  })
  it('writes dollars as people do', () => {
    expect(formatDollars(150)).toBe('$150')
    expect(formatDollars(2.5)).toBe('$2.50')
    expect(formatDollars(109.82)).toBe('$109.82')
  })
})

describe('an expired login is not a network problem (lane R, live-state 10)', () => {
  it('a 4003 close turns the link signed out and stops retrying', () => {
    vi.useFakeTimers()
    const server = fakeServer()
    const client = new LiveClient({ factory: server.factory, url: 'ws://x', baseDelayMs: 10 })
    client.start()
    server.last().hello()
    server.last().drop(4003)
    flushSync()
    expect(client.socket.state).toBe('signed-out')
    vi.advanceTimersByTime(60_000)
    expect(server.sockets).toHaveLength(1)
    client.stop()
  })

  // Lane Q (sec1-page-with-ended-session-reconnects-for-ever.md): a server with a login refuses the socket of
  // a session that ended with HTTP 401 before it opens, which a browser reports only as 1006.
  const refusedBeforeHello = async (me: { loginRequired: boolean; authenticated: boolean } | null) => {
    vi.useFakeTimers()
    const server = fakeServer()
    const whoAmI = vi.fn(async () => me)
    const client = new LiveClient({ factory: server.factory, url: 'ws://x', baseDelayMs: 10, whoAmI })
    client.start()
    server.last().hello()
    server.last().drop(1006) // the server restarted with a new token: the session ended
    vi.advanceTimersByTime(20)
    server.last().drop(1006) // the reconnect is refused before its hello
    for (let i = 0; i < 5; i++) await Promise.resolve() // the answer arrives
    expect(whoAmI).toHaveBeenCalledTimes(1)
    flushSync()
    return { client, server }
  }

  it('a socket refused before its hello, when a login is required and missing, turns the link signed out', async () => {
    const { client, server } = await refusedBeforeHello({ loginRequired: true, authenticated: false })
    expect(client.socket.state).toBe('signed-out')
    const opened = server.sockets.length
    vi.advanceTimersByTime(60_000)
    expect(server.sockets).toHaveLength(opened)
    client.stop()
  })

  it('a socket refused before its hello while still signed in, or with the server away, keeps reconnecting', async () => {
    for (const me of [
      { loginRequired: true, authenticated: true },
      { loginRequired: false, authenticated: false },
      null,
    ]) {
      const { client, server } = await refusedBeforeHello(me)
      expect(client.socket.state, JSON.stringify(me)).toBe('offline')
      const opened = server.sockets.length
      vi.advanceTimersByTime(60_000)
      expect(server.sockets.length, JSON.stringify(me)).toBeGreaterThan(opened)
      client.stop()
    }
  })
})

describe('question cards (lane R, for-you lane and live-state 4)', () => {
  it("Ratchet's own decisions say what to do and offer no button that cannot work", () => {
    render(QuestionCard, {
      props: {
        projectId: 'p',
        question: question({
          id: 'discovery:outcome',
          kind: 'client-question',
          lane: 'you',
          summary: 'Which levels come first?',
        }),
        task: undefined,
        actions,
      },
    })
    // No Ratchet line is known here: the command names the stand-in a person replaces, never a bare `ratchet` (RS-CMD).
    expect(screen.getByTestId('decision-help-command').textContent).toBe(
      `<this project's ratchet> discovery answer outcome "your answer"`,
    )
    expect(screen.queryByTestId('answer-open')).toBeNull()
    expect(screen.queryByTestId('use-recommendation')).toBeNull()
  })

  it('a product question of discovery is answered from its card with discovery answer (lane D’s action)', async () => {
    const discoverySpec = { ...answerSpec, name: 'discovery.answer' as const, consequence: 'Records your answer.' }
    const withDiscovery: ActionsState = {
      catalogue: { 'question.answer': answerSpec, 'discovery.answer': discoverySpec },
      problem: null,
      available: (name) =>
        name === 'discovery.answer' ? discoverySpec : name === 'question.answer' ? answerSpec : null,
    }
    const posted: unknown[] = []
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      posted.push(JSON.parse(String(init.body)))
      const body = {
        id: 'c-disc',
        projectId: 'p',
        action: 'discovery.answer',
        params: {},
        targets: [{ kind: 'question', id: 'discovery:outcome' }],
        lock: 'lock',
        actor: 'ui:owner',
        via: 'ui',
        state: 'queued',
        position: 1,
        waitingFor: null,
        argv: null,
        createdAt: iso(0),
        startedAt: null,
        finishedAt: null,
        tries: 0,
        result: null,
      }
      return new Response(JSON.stringify(body), { status: 202, headers: { 'content-type': 'application/json' } })
    })
    render(QuestionCard, {
      props: {
        projectId: 'p',
        question: question({
          id: 'discovery:outcome',
          kind: 'client-question',
          lane: 'you',
          summary: 'Which levels first?',
        }),
        task: undefined,
        actions: withDiscovery,
      },
    })
    expect(screen.queryByTestId('decision-help')).toBeNull()
    await fireEvent.click(screen.getByTestId('answer-open'))
    await fireEvent.input(screen.getByTestId('answer-text'), { target: { value: 'The jungle levels first.' } })
    await fireEvent.click(screen.getByTestId('answer-discovery-press'))
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toEqual({
      action: 'discovery.answer',
      params: { questionId: 'outcome', answer: 'The jungle levels first.' },
      seen: { 'question:discovery:outcome': 'open' },
    })
    vi.unstubAllGlobals()
  })

  it('the plan card holds the plan to read in place, not a link to the work map (lane R: the map was empty in plan review)', () => {
    render(QuestionCard, {
      props: {
        projectId: 'p',
        question: question({ id: 'discovery:plan', kind: 'plan-review', lane: 'you' }),
        task: undefined,
        actions,
      },
    })
    expect(screen.getByTestId('plan-reading').textContent).toContain('Read the plan')
    expect(screen.queryByTestId('decision-look')).toBeNull()
  })

  it('an escalation can be answered', () => {
    render(QuestionCard, { props: { projectId: 'p', question: question({ id: 'E0041' }), task: undefined, actions } })
    expect(screen.getByTestId('answer-open')).toBeTruthy()
    expect(screen.queryByTestId('decision-help')).toBeNull()
  })

  it('an answer already sent is shown in place, also after leaving the card, instead of a new Answer button', () => {
    commands.receive({
      id: 'c-ans',
      projectId: 'p',
      action: 'question.answer',
      params: {},
      targets: [{ kind: 'question', id: 'E0042' }],
      lock: 'lock',
      actor: 'ui:owner',
      via: 'ui',
      state: 'waiting-lock',
      position: 1,
      waitingFor: null,
      argv: ['decide', 'E0042'],
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      tries: 1,
      result: null,
    })
    render(QuestionCard, { props: { projectId: 'p', question: question({ id: 'E0042' }), task: undefined, actions } })
    expect(screen.getByTestId('question-pending').textContent).toContain(
      'Your answer: Waiting for the supervisor to finish its current cycle',
    )
    expect(screen.queryByTestId('answer-open')).toBeNull()
  })
})

describe('Right now (lane F: doubled ended lanes; lane R: one reason)', () => {
  it('a try seen under two ids while it ran leaves one ended lane, not two', async () => {
    vi.useFakeTimers({ now: T0 })
    const tasks = new Map([['T1', task({ id: 'T1', status: 'merged', latestOutcome: 'accepted' })]])
    const both = new Map([
      ['111-a1', activity({ id: '111-a1', kind: 'worker', taskId: 'T1', attempt: 1, startedAt: iso(-60_000) })],
      [
        'worker-T1-1',
        activity({ id: 'worker-T1-1', kind: 'worker', taskId: 'T1', attempt: 1, startedAt: iso(-60_000) }),
      ],
    ])
    const view = render(RightNow, {
      props: {
        projectId: 'p',
        activities: both,
        tasks,
        runState: runState({ state: 'working', agents: 1 }),
        runOrder: [],
        supervisor: null,
      },
    })
    await view.rerender({
      projectId: 'p',
      activities: new Map(),
      tasks,
      runState: runState({ state: 'idle' }),
      runOrder: [],
      supervisor: null,
    })
    flushSync()
    expect(screen.getAllByTestId('lane-ended')).toHaveLength(1)
  })

  it('starts a fresh exit timer after a reconnect revives the same activity', async () => {
    vi.useFakeTimers({ now: T0 })
    const live = new Map([['worker', activity({ id: 'worker', kind: 'worker', taskId: 'T1', attempt: 1 })]])
    const props = (activities: Map<string, Activity>) => ({
      projectId: 'p',
      activities,
      tasks: new Map([['T1', task({ id: 'T1' })]]),
      runState: runState({ state: 'working', agents: 1 }),
      runOrder: [],
      supervisor: null,
      lingerMs: 5000,
    })
    const view = render(RightNow, { props: props(live) })
    await view.rerender(props(new Map()))
    vi.advanceTimersByTime(4000)
    await view.rerender(props(live))
    await view.rerender(props(new Map()))
    vi.advanceTimersByTime(2000)
    flushSync()
    expect(screen.getByTestId('lane-ended')).toBeTruthy()
    vi.advanceTimersByTime(3001)
    flushSync()
    expect(screen.queryByTestId('lane-ended')).toBeNull()
  })

  it('while the coach works on a try, that try is not shown as ended, and never with the try before it (FU2)', async () => {
    vi.useFakeTimers({ now: T0 })
    // Try 1 failed; try 2 runs, and Ratchet drops its worker's activity while the coach works on it.
    const running = new Map([['T1', task({ id: 'T1', status: 'running', tries: 2, latestOutcome: 'gate-fail' })]])
    const worker = activity({ id: 'w2', kind: 'worker', taskId: 'T1', attempt: 2, startedAt: iso(-5_000) })
    const coach = activity({ id: 'c2', kind: 'coach', taskId: 'T1', attempt: 2, startedAt: iso(-1_000) })
    const props = (activities: Map<string, Activity>) => ({
      projectId: 'p',
      activities,
      tasks: running,
      runState: runState({ state: 'working', agents: 1 }),
      runOrder: [],
      supervisor: null,
    })
    const view = render(RightNow, { props: props(new Map([['w2', worker]])) })
    await view.rerender(props(new Map([['c2', coach]])))
    flushSync()
    expect(screen.getByTestId('lane-c2')).toBeTruthy()
    expect(screen.queryAllByTestId('lane-ended')).toHaveLength(0)
    // Nothing runs and the task still says try 2 runs: the worker's lane ended, its outcome is not known yet.
    await view.rerender(props(new Map()))
    flushSync()
    const ended = screen.getByTestId('lane-w2').querySelector('[data-testid="lane-ended"]')
    expect(ended?.textContent).toContain('the outcome is being recorded')
    expect(ended?.textContent).not.toContain('test')
  })

  it('a lane does not repeat Ratchet’s detail when it says what the lane already says (live run: the planner)', () => {
    vi.useFakeTimers({ now: T0 })
    const planner = activity({ id: 'a1', kind: 'plan', taskId: null, attempt: null, detail: 'planning the next tasks' })
    const suite = activity({
      id: 'a3',
      kind: 'baseline',
      taskId: null,
      attempt: null,
      detail: 'running the full test suite on the current version',
    })
    const coach = activity({ id: 'a2', kind: 'coach', taskId: null, attempt: null, detail: 'after try 2 of T0074' })
    render(RightNow, {
      props: {
        projectId: 'p',
        activities: new Map([
          ['a1', planner],
          ['a2', coach],
          ['a3', suite],
        ]),
        tasks: new Map(),
        runState: runState({ state: 'working' }),
        runOrder: [],
        supervisor: null,
        stalledSince: null,
      },
    })
    const lane = screen.getByTestId('lane-a1').textContent ?? ''
    expect(lane.match(/Planning the next tasks/g)).toHaveLength(1)
    expect(screen.getByTestId('lane-a2').textContent).toContain('after try 2 of T0074')
    expect(screen.getByTestId('lane-a3').textContent).not.toContain('running the full test suite')
  })

  it('a lane keeps its task id and its try each whole, so a long id wraps between them (demo sandbox: "try / 1")', () => {
    vi.useFakeTimers({ now: T0 })
    const worker = activity({ id: 'w1', kind: 'worker', taskId: 'exhibit-44a', attempt: 1, detail: null })
    render(RightNow, {
      props: {
        projectId: 'p',
        activities: new Map([['w1', worker]]),
        tasks: new Map(),
        runState: runState({ state: 'working' }),
        runOrder: [],
        supervisor: null,
        stalledSince: null,
      },
    })
    const ids = screen.getByTestId('lane-w1').querySelector('.ids')
    expect([...(ids?.querySelectorAll('.part') ?? [])].map((part) => part.textContent)).toEqual([
      'exhibit-44a',
      'Attempt 1',
    ])
    expect(ids?.textContent).toBe('exhibit-44a · Attempt 1')
  })

  it('a stuck supervisor gets one reason, said once', () => {
    vi.useFakeTimers({ now: T0 })
    render(RightNow, {
      props: {
        projectId: 'p',
        activities: new Map(),
        tasks: new Map(),
        runState: runState({ state: 'stuck', since: iso(-40 * 60_000) }),
        runOrder: [],
        supervisor: null,
        stalledSince: iso(-40 * 60_000),
      },
    })
    const text = screen.getByTestId('idle').textContent ?? ''
    expect(text).toContain('no sign of life for 40 min')
    expect(text).not.toContain('It has been like this')
  })

  it('what a waiting task waits for keeps its spaces (lane R audit: "waits for an answer(E0001)")', () => {
    vi.useFakeTimers({ now: T0 })
    render(RightNow, {
      props: {
        projectId: 'p',
        activities: new Map(),
        tasks: new Map(),
        runState: runState({ state: 'idle', idleReason: 'nothing-eligible' }),
        runOrder: [
          { taskId: 'add', position: null, waitsFor: { kind: 'question', taskIds: [], detail: 'E0001' } },
          { taskId: 'mul', position: null, waitsFor: { kind: 'dependencies', taskIds: ['add'], detail: null } },
        ],
        supervisor: null,
      },
    })
    const words = screen.getAllByTestId('idle-wait-words').map((el) => el.textContent)
    expect(words[0]).toBe('waits for an answer (E0001)')
    expect(words[1]).toMatch(/: add$/)
  })
})

describe('a question’s suggestion in plain words (issue question-card-suggestion-shows-cli-syntax)', () => {
  it('leaves out the sentences that tell a terminal user which command to type', async () => {
    const { plainAdvice } = await import('../../src/routes/now/now-model.ts')
    const ratchet =
      'Answer what the worker asks for. ratchet decide <this escalation\'s id> "<your ruling>" --retry puts your answer into the next brief and returns the task to ready; ratchet decide <this escalation\'s id> "<your ruling>" --supersede withdraws it.'
    expect(plainAdvice(ratchet)).toBe('Answer what the worker asks for.')
    expect(plainAdvice('Keep the beetle at 2 px a frame. It matches the level design.')).toBe(
      'Keep the beetle at 2 px a frame. It matches the level design.',
    )
    expect(plainAdvice('Edit config.js and retry.')).toBe('Edit config.js and retry.')
    expect(plainAdvice('ratchet task retry T1')).toBe('ratchet task retry T1')
  })
})

describe("RS-CMD: what to do instead names this project's own Ratchet, and copies it whole", () => {
  it("a preview to review on an observed project: each command starts with the project's line", async () => {
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    const argv = ['node', '/opt/ratchet/bin/ratchet.mjs', '--repo', '/home/me/game']
    render(QuestionCard, {
      props: {
        projectId: 'p',
        question: question({ id: 'discovery:title-screen', kind: 'element-review', lane: 'you', clientDecision: null }),
        task: undefined,
        actions: { catalogue: {}, problem: null, available: () => null },
        ratchetLine: { argv, line: argv.join(' ') },
      },
    })
    const line = 'node /opt/ratchet/bin/ratchet.mjs --repo /home/me/game'
    expect(screen.getAllByTestId('decision-help-command').map((code) => code.textContent)).toEqual([
      `${line} discovery show`,
      `${line} discovery accept title-screen`,
      `${line} discovery feedback title-screen`,
    ])
    await fireEvent.click(screen.getAllByRole('button', { name: 'Copy the command' })[1] as HTMLElement)
    expect(writeText).toHaveBeenCalledWith(`${line} discovery accept title-screen`)
    vi.unstubAllGlobals()
  })
})
