import { type ActionSpec, type GoalState, type RatchetLine, UNKNOWN_RATCHET } from '@ratchet-ui/shared'
import { fireEvent, render, screen } from '@testing-library/svelte'
import { tick } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import GoalTab from '../../src/routes/steer/GoalTab.svelte'

const PATHS = { repo: '/home/me/game', stateDir: '/home/me/game/.ratchet' }
const SPELLINGS = { repo: [], stateDir: [] }
const GOAL = '# Goal\n\nA small platformer with three levels.\n'

const SPEC: ActionSpec = {
  name: 'goal.set',
  label: 'Set goal',
  lock: 'lock',
  capability: 'goal.set',
  consequence: 'Replaces the project’s goal and approves it.',
  confirm: true,
  available: true,
  unavailableReason: null,
}

function goal(over: Partial<GoalState> = {}): GoalState {
  return {
    approved: { text: GOAL, approvedAt: '2026-11-18T22:00:00.000Z' },
    pending: null,
    limit: 4000,
    revision: 'rev-1',
    ...over,
  }
}

let posted: unknown[] = []
beforeEach(() => {
  posted = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null
      if (init?.method === 'POST') posted.push(body)
      return new Response(JSON.stringify({ id: 'c1', state: 'queued', action: body?.action, params: body?.params }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      })
    }),
  )
})
afterEach(() => vi.unstubAllGlobals())

function tab(over: { goal?: GoalState; spec?: ActionSpec | undefined; ratchetLine?: RatchetLine | null } = {}) {
  return render(GoalTab, {
    projectId: 'p',
    goal: over.goal ?? goal(),
    paths: PATHS,
    spellings: SPELLINGS,
    spec: 'spec' in over ? over.spec : SPEC,
    onchanged: () => {},
    ratchetLine: over.ratchetLine ?? null,
  })
}

const box = () => screen.getByTestId('goal-text') as HTMLTextAreaElement
const press = () => screen.getByTestId('goal-set-press') as HTMLButtonElement

describe('the goal on Steer (CORE-5, follow-up item 2)', () => {
  it('shows the approved goal; nothing can be sent before it is edited', () => {
    tab()
    expect(box().value).toBe(GOAL)
    expect(screen.getByTestId('goal-approved').textContent).toContain('Approved')
    expect(screen.getByTestId('goal-approved').querySelector('time')?.getAttribute('datetime')).toBe(
      '2026-11-18T22:00:00.000Z',
    )
    expect(press().disabled).toBe(true)
    expect(screen.queryByTestId('goal-diff')).toBeNull()
  })

  it('shows what changes before anything is sent, then asks to confirm, then sends one goal.set as typed', async () => {
    tab()
    const text = `${GOAL}\nIt runs in a browser.\n`
    await fireEvent.input(box(), { target: { value: text } })
    // The difference is shown before the button is pressed.
    const diff = screen.getByTestId('goal-diff')
    expect(diff.textContent).toContain('It runs in a browser.')
    expect(screen.getByTestId('goal-edited').textContent).toContain('edited, not sent')
    expect(press().disabled).toBe(false)
    await fireEvent.click(press())
    // The confirmation says what the change does; nothing is sent until it is confirmed.
    expect(screen.getByTestId('confirm-consequence').textContent).toBe('Replaces the project’s goal and approves it.')
    expect(posted).toEqual([])
    await fireEvent.click(screen.getByTestId('confirm-button'))
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toEqual({ action: 'goal.set', params: { text }, seen: { 'goal:goal': 'rev-1' } })
  })

  it('refuses what Ratchet refuses, at its place: empty, its template, too long, a trespass', async () => {
    tab({ goal: goal({ limit: 50 }) })
    const problems = () => [...screen.getByTestId('goal-problems').querySelectorAll('li')].map((li) => li.dataset.code)
    await fireEvent.input(box(), { target: { value: '   \n' } })
    expect(problems()).toEqual(['empty'])
    expect(press().disabled).toBe(true)
    expect(screen.queryByTestId('goal-diff')).toBeNull()
    await fireEvent.input(box(), { target: { value: '<!-- ratchet goal template: replace this -->' } })
    expect(problems()).toEqual(['template'])
    await fireEvent.input(box(), { target: { value: `# Goal\n\nSee ${PATHS.stateDir}/tasks, and keep it short.` } })
    expect(problems()).toEqual(['trespass', 'over-limit'])
    expect(screen.getByTestId('goal-problems').textContent).toContain('over the 50 a goal may have')
  })

  it('a text nobody approved is shown as pending, and an edit can start from it', async () => {
    tab({ goal: goal({ pending: { text: '# Goal\n\nTheirs.\n' }, revision: 'rev-2' }) })
    expect(screen.getByTestId('goal-pending').textContent).toContain('nobody approved')
    expect(box().value).toBe(GOAL)
    await fireEvent.click(screen.getByTestId('goal-edit-pending'))
    await tick()
    expect(box().value).toBe('# Goal\n\nTheirs.\n')
    expect(screen.getByTestId('goal-diff').textContent).toContain('Theirs.')
  })

  it('is read only, with why, in an observe-only project or where Ratchet cannot set a goal', () => {
    const view = tab({ spec: { ...SPEC, available: false, unavailableReason: 'observe-only' } })
    expect(box().readOnly).toBe(true)
    expect(screen.queryByTestId('goal-set-press')).toBeNull()
    expect(screen.getByTestId('goal-read-only').textContent).toContain('observed only')
    view.unmount()
    tab({ spec: { ...SPEC, available: false, unavailableReason: 'missing-capability' }, ratchetLine: null })
    expect(screen.queryByTestId('goal-set-press')).toBeNull()
    expect(screen.getByTestId('goal-read-only').textContent).toContain('cannot set a goal from here')
    // RS-CMD: without the project's own line, the command says so rather than naming a bare `ratchet`.
    expect(screen.getByTestId('goal-read-only').textContent).toContain(`run “${UNKNOWN_RATCHET} goal approve”`)
  })

  it('when the goal changes during an edit, asks which text to keep before it can be sent', async () => {
    const view = tab()
    const mine = `${GOAL}\nMine.\n`
    await fireEvent.input(box(), { target: { value: mine } })
    const theirs = `${GOAL}\nTheirs.\n`
    await view.rerender({ goal: goal({ approved: { text: theirs, approvedAt: null }, revision: 'rev-2' }) })
    expect(screen.getByTestId('goal-conflict').textContent).toContain('The goal changed while you were editing')
    expect(box().value).toBe(mine)
    expect(press().disabled).toBe(true)
    expect(screen.queryByTestId('goal-diff')).toBeNull()

    // Keep my text: the difference is now against their goal, and sending names the revision seen now.
    await fireEvent.click(screen.getByTestId('goal-keep-mine'))
    expect(screen.queryByTestId('goal-conflict')).toBeNull()
    expect(screen.getByTestId('goal-diff').textContent).toContain('Theirs.')
    await fireEvent.click(press())
    await fireEvent.click(screen.getByTestId('confirm-button'))
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toMatchObject({ params: { text: mine }, seen: { 'goal:goal': 'rev-2' } })
  })

  it('“Take theirs” drops the edit for the goal set meanwhile', async () => {
    const view = tab()
    await fireEvent.input(box(), { target: { value: `${GOAL}\nMine.\n` } })
    const theirs = `${GOAL}\nTheirs.\n`
    await view.rerender({ goal: goal({ approved: { text: theirs, approvedAt: null }, revision: 'rev-2' }) })
    await fireEvent.click(screen.getByTestId('goal-take-theirs'))
    await tick()
    expect(box().value).toBe(theirs)
    expect(screen.queryByTestId('goal-conflict')).toBeNull()
    expect(press().disabled).toBe(true)
  })

  it('a goal with a part hidden as a secret says so first, and is never sent back with the marker (lane R)', async () => {
    const hidden = '# Goal\n\nDeploy with the key ‹redacted› to the test host.\n'
    const ratchetLine = { argv: ['node', '/r/ratchet.mjs', '--repo', '/p'], line: 'node /r/ratchet.mjs --repo /p' }
    tab({ goal: goal({ approved: { text: hidden, approvedAt: null } }), ratchetLine })
    expect(screen.getByTestId('goal-masked').textContent).toContain('looks like a secret')
    // RS-CMD (lane R): the command it names is the project's own Ratchet line, never a bare `ratchet`.
    expect(screen.getByTestId('goal-masked-command').textContent).toBe('node /r/ratchet.mjs --repo /p goal set')
    await fireEvent.input(box(), { target: { value: `${hidden}\nAlso keep the logs.\n` } })
    const codes = [...screen.getByTestId('goal-problems').querySelectorAll('li')].map((li) => li.dataset.code)
    expect(codes).toEqual(['redacted'])
    expect(press().disabled).toBe(true)
    // Rewritten without the marker, it can be sent.
    await fireEvent.input(box(), { target: { value: '# Goal\n\nDeploy to the test host with its own key.\n' } })
    expect(screen.queryByTestId('goal-problems')).toBeNull()
    expect(press().disabled).toBe(false)
  })

  it('says when no goal is approved', () => {
    tab({ goal: goal({ approved: null, pending: { text: '# Draft\n' } }) })
    expect(screen.getByTestId('goal-approved').textContent).toContain('No goal is approved')
    expect(box().value).toBe('# Draft\n')
    expect(screen.queryByTestId('goal-pending')).toBeNull()
  })
})
