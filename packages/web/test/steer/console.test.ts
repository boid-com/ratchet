import type { ActionSpec, Command, ConsoleMessage, ConsoleProposal, ConsoleSession } from '@ratchet-ui/shared'
import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { tick } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { commands } from '../../src/lib/live/commands.svelte.ts'
import Conversation from '../../src/routes/steer/console/Conversation.svelte'
import { ConversationStore } from '../../src/routes/steer/console/console.svelte.ts'
import ProposalCard from '../../src/routes/steer/console/ProposalCard.svelte'

const PAUSE: ActionSpec = {
  name: 'run.pause',
  label: 'Pause',
  lock: 'no-lock',
  capability: null,
  consequence: 'Running agents finish what they are doing; nothing new starts until you resume.',
  confirm: false,
  available: true,
  unavailableReason: null,
}

const session = (over: Partial<ConsoleSession> = {}): ConsoleSession => ({
  id: 's1',
  projectId: 'p',
  title: 'What is running?',
  model: 'sonnet',
  createdAt: '2026-11-19T00:00:00.000Z',
  updatedAt: '2026-11-19T00:00:00.000Z',
  state: 'idle',
  problem: null,
  ...over,
})

const proposal = (over: Partial<ConsoleProposal> = {}): ConsoleProposal => ({
  kind: 'proposal',
  id: 'm3',
  seq: 3,
  at: '2026-11-19T00:00:01.000Z',
  action: 'run.pause',
  params: {},
  reason: 'You asked to pause.',
  label: 'Pause',
  consequence: PAUSE.consequence,
  command: 'ratchet pause',
  state: 'proposed',
  seen: {},
  problem: null,
  commandId: null,
  decidedBy: null,
  decidedAt: null,
  ...over,
})

const queued = (id: string): Command => ({
  id,
  projectId: 'p',
  action: 'run.pause',
  params: {},
  targets: [{ kind: 'project', id: null }],
  lock: 'no-lock',
  actor: 'ui:owner',
  via: 'console',
  state: 'queued',
  position: null,
  waitingFor: null,
  argv: ['pause'],
  createdAt: '2026-11-19T00:00:02.000Z',
  startedAt: null,
  finishedAt: null,
  tries: 0,
  result: null,
})

let requests: Array<{ url: string; method: string; body: unknown }> = []
beforeEach(() => {
  requests = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null
      requests.push({ url: String(url), method: init?.method ?? 'GET', body })
      const answer = String(url).endsWith('/confirm') ? queued('c9') : { ok: true }
      return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } })
    }),
  )
})
afterEach(() => vi.unstubAllGlobals())

function store(messages: ConsoleMessage[], over: Partial<ConsoleSession> = {}): ConversationStore {
  const s = new ConversationStore('p', 's1')
  s.applySnapshot(0, { session: session(over), messages })
  return s
}

describe('the conversation store (WP G4)', () => {
  it('adds messages in order and replaces a proposal when its state changes', () => {
    const s = store([{ kind: 'user', id: 'm1', seq: 1, at: 'x', text: 'hi', author: 'ui:owner' }])
    s.applyEvents([
      { type: 'message', message: proposal() },
      { type: 'message', message: { kind: 'assistant', id: 'm2', seq: 2, at: 'x', text: 'Hello.' } },
      { type: 'session', session: session({ state: 'thinking' }) },
      { type: 'nonsense' },
    ])
    expect(s.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3'])
    expect(s.session?.state).toBe('thinking')
    s.applyEvents([{ type: 'message', message: proposal({ state: 'dismissed', decidedBy: 'ui:owner' }) }])
    expect(s.messages).toHaveLength(3)
    expect(s.messages.at(-1)).toMatchObject({ state: 'dismissed' })
  })
})

describe('a proposed action (WP G4.1, GDN-6)', () => {
  it('says what will happen in words, shows the exact command on expand, and Confirm issues it', async () => {
    render(ProposalCard, { projectId: 'p', sessionId: 's1', proposal: proposal(), spec: PAUSE })
    const card = screen.getByTestId('proposal')
    expect(card.textContent).toContain('Pause')
    expect(card.textContent).toContain('nothing new starts until you resume')
    expect(card.textContent).toContain('The console’s reason:')
    expect(screen.getByTestId('proposal-command').textContent).toBe('ratchet pause')
    expect(card.querySelector('details')?.open).toBe(false)
    await fireEvent.click(screen.getByTestId('proposal-confirm'))
    await tick()
    expect(requests.map((r) => [r.method, r.url])).toEqual([
      ['POST', '/api/projects/p/console/sessions/s1/proposals/m3/confirm'],
    ])
    expect(commands.get('c9')?.via).toBe('console')
  })

  it('an action that saves a text from a file shows that text, which its command line cannot', () => {
    // var/night/issues/r-steer-settings-console-review.md item 2: Confirm replaced the standing decisions
    // with text the user was never shown (the command reads `--file=<a file with the text>`).
    const rulings = '# Decisions\n\n- Keep the jump arc from T0012.\n- Levels are 320 px tall.'
    render(ProposalCard, {
      projectId: 'p',
      sessionId: 's1',
      proposal: proposal({
        action: 'decisions.set',
        params: { text: rulings },
        label: 'Replace the standing decisions',
        command: "ratchet decisions set '--file=<a file with the text>'",
      }),
      spec: { ...PAUSE, name: 'decisions.set', confirm: true },
    })
    const shown = screen.getByTestId('proposal-text').textContent ?? ''
    expect(shown).toContain('The text it will save, as the console wrote it:')
    expect(shown).toContain('Keep the jump arc from T0012.')
    expect(shown).toContain('Levels are 320 px tall.')
  })

  it('a waiting decisions proposal shows what changes against the text in force (lane R review, item 2)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: RequestInfo | URL) => {
        requests.push({ url: String(url), method: 'GET', body: null })
        const state = (kind: string, text: string) => ({
          kind,
          text,
          chars: text.length,
          limit: 6000,
          inBriefs: text.length,
          version: 1,
          revision: 'r',
        })
        const snapshot = {
          decisions: state('decisions', '# Decisions\n\n- Keep the jump arc from T0012.\n'),
          lessons: state('lessons', ''),
          goal: { approved: { text: '# Goal\n', approvedAt: null }, pending: null, limit: 4000, revision: 'g' },
          notes: [],
          spellings: { repo: [], stateDir: [] },
        }
        return new Response(JSON.stringify(snapshot), { status: 200, headers: { 'content-type': 'application/json' } })
      }),
    )
    render(ProposalCard, {
      projectId: 'p',
      sessionId: 's1',
      proposal: proposal({
        action: 'decisions.set',
        params: { text: '# Decisions\n\n- Keep the jump arc from T0012.\n- Levels are 320 px tall.' },
        label: 'Replace the standing decisions',
      }),
      spec: { ...PAUSE, name: 'decisions.set', confirm: true },
    })
    const diff = await screen.findByTestId('proposal-diff')
    expect(requests.map((r) => r.url)).toEqual(['/api/projects/p/directives'])
    expect(diff.textContent).toContain('What changes in the standing decisions:')
    expect(diff.textContent).toContain('Levels are 320 px tall.')
    // The whole text is still there, as the console's text; and its size against what briefs include.
    expect(screen.getByTestId('proposal-text').textContent).toContain('as the console wrote it')
    expect(screen.getByTestId('proposal-size').textContent).toBe('After this save: 71 of 6,000 characters.')
  })

  it('a conversation that could not be read offers to try again (lane R review, item 14)', async () => {
    const s = new ConversationStore('p', 's1')
    s.fail('The connection to the server was lost.')
    const onretry = vi.fn()
    render(Conversation, { store: s, specs: {}, onretry })
    expect(screen.getByText('The conversation could not be read')).toBeTruthy()
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(onretry).toHaveBeenCalledOnce()
  })

  it('an action without a text shows none', () => {
    render(ProposalCard, { projectId: 'p', sessionId: 's1', proposal: proposal(), spec: PAUSE })
    expect(screen.queryByTestId('proposal-text')).toBeNull()
  })

  it('Dismiss runs nothing: it only tells the server', async () => {
    render(ProposalCard, { projectId: 'p', sessionId: 's1', proposal: proposal(), spec: PAUSE })
    await fireEvent.click(screen.getByTestId('proposal-dismiss'))
    await tick()
    expect(requests.map((r) => r.url)).toEqual(['/api/projects/p/console/sessions/s1/proposals/m3/dismiss'])
  })

  it('a confirmed card shows who confirmed it and the command’s state', () => {
    commands.receive({
      ...queued('c10'),
      state: 'done',
      result: { outcome: 'ok', exitCode: 0, code: null, message: null, document: null, stderrTail: '', ms: 80 },
    })
    render(ProposalCard, {
      projectId: 'p',
      sessionId: 's1',
      proposal: proposal({
        state: 'confirmed',
        commandId: 'c10',
        decidedBy: 'ui:owner',
        decidedAt: '2026-11-19T00:00:03.000Z',
      }),
      spec: PAUSE,
    })
    expect(screen.queryByTestId('proposal-confirm')).toBeNull()
    const outcome = screen.getByTestId('proposal-outcome').textContent ?? ''
    expect(outcome).toContain('Confirmed by owner, in this interface')
    expect(outcome).toContain('Done')
  })

  it('B8.2 observe-only: no actionable card', () => {
    render(ProposalCard, {
      projectId: 'p',
      sessionId: 's1',
      proposal: proposal(),
      spec: { ...PAUSE, available: false, unavailableReason: 'observe-only' },
    })
    expect(screen.queryByTestId('proposal-confirm')).toBeNull()
    expect(screen.queryByTestId('proposal-dismiss')).toBeNull()
    expect(screen.getByTestId('proposal-unavailable').textContent).toContain('observed only')
  })
})

describe('the conversation (WP G4.1)', () => {
  it('shows each kind of entry, attributed, and sends a message', async () => {
    const s = store([
      { kind: 'user', id: 'm1', seq: 1, at: 'x', text: 'What is running?', author: 'ui:owner' },
      { kind: 'read', id: 'm2', seq: 2, at: 'x', path: '', ok: true, note: null },
      { kind: 'read', id: 'm3', seq: 3, at: 'x', path: '/../x', ok: false, note: 'not a read route of this project' },
      { kind: 'assistant', id: 'm4', seq: 4, at: 'x', text: 'Nothing is **running**.' },
      { kind: 'notice', id: 'm5', seq: 5, at: 'x', tone: 'warn', text: 'The server restarted.' },
    ])
    render(Conversation, { store: s, specs: { 'run.pause': PAUSE } })
    const items = screen.getAllByTestId('console-message')
    expect(items.map((item) => item.dataset.kind)).toEqual(['user', 'read', 'read', 'assistant', 'notice'])
    expect(items[0]?.textContent).toContain('owner, in this interface')
    expect(items[1]?.textContent).toContain('Looked at the project as it is now')
    expect(items[2]?.textContent).toContain('Could not look at /../x: not a read route of this project')
    expect(items[3]?.textContent).toContain('The console')
    expect(within(items[3] as HTMLElement).getByText('running').tagName).toBe('STRONG')
    await fireEvent.input(screen.getByTestId('console-text'), { target: { value: 'And now?' } })
    await fireEvent.click(screen.getByTestId('console-send'))
    await tick()
    expect(requests).toEqual([
      { url: '/api/projects/p/console/sessions/s1/messages', method: 'POST', body: { text: 'And now?' } },
    ])
  })

  it('while the console thinks it says so, offers Stop and holds Send', () => {
    render(Conversation, { store: store([], { state: 'thinking' }), specs: {} })
    expect(screen.getByTestId('console-thinking').textContent).toContain('The console is thinking')
    expect(screen.getByTestId('console-stop')).toBeTruthy()
    expect((screen.getByTestId('console-send') as HTMLButtonElement).disabled).toBe(true)
  })

  it('a console that stopped says why and that a message starts it again', () => {
    render(Conversation, {
      store: store([], { state: 'failed', problem: 'The console stopped unexpectedly: auth' }),
      specs: {},
    })
    expect(screen.getByTestId('console-failed').textContent).toContain('Send a message to start it again.')
  })
})
