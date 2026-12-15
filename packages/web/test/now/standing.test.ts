/**
 * RS-2: the standing card answers the owner's test (docs/briefs/RUN-STATES-BRIEF.md section 1) from the run
 * state alone: moving or not; since when and for how long; why, with the records one tap away; what ends it,
 * as commands to copy; who must act; whether anybody is told. The standings are shaped as RS-1 derives them
 * for a real Ratchet run (packages/server/test/standing-sandbox.test.ts); the browser tests drive real runs.
 */
import { NOBODY_TOLD_WORDS, type RunState, type Standing } from '@ratchet-ui/shared'
import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AlertsStrip from '../../src/routes/now/AlertsStrip.svelte'
import StandingCard from '../../src/routes/now/Standing.svelte'
import { iso, runState, T0 } from '../fixtures/project-view.ts'

const INTEGRATION = 'refs/heads/ratchet/integration'
const FROM = 'a'.repeat(40)
const TO = 'b'.repeat(40)
const HOUR = 3_600_000

const halted: Standing = {
  kind: 'halted',
  since: iso(-(7 * HOUR + 18 * 60_000)),
  cause: {
    code: 'outside-edit',
    detail: `integrity: ${INTEGRATION}`,
    records: [
      { kind: 'event', id: '41', label: 'halt', at: iso(-7 * HOUR) },
      { kind: 'ref', id: INTEGRATION, label: `is ${TO}, expected ${FROM}`, at: null },
      { kind: 'question', id: 'E0003', label: 'integrity', at: null },
    ],
  },
  remedy: [
    { action: 'restore-branch', command: ['git', 'update-ref', INTEGRATION, FROM], targets: [INTEGRATION] },
    { action: 'unhalt', command: ['ratchet', 'unhalt'], targets: [] },
    { action: 'integration-adopt', command: ['ratchet', 'integration', 'adopt', TO], targets: [TO] },
  ],
  actor: { who: 'person', at: null },
  said: { times: 3, lastAt: iso(-HOUR), skippedCycles: 26 },
}

function card(run: Partial<RunState>, buttons: readonly ('unhalt' | 'resume')[] = []) {
  return render(StandingCard, { props: { projectId: 'demo', run: runState(run), buttons } })
}

beforeEach(() => vi.useFakeTimers({ now: T0 }))
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('the standing card (RS-2)', () => {
  it('a halt by an outside change: stopped for 7 h 18 min, why with the branch, the three steps, a person must act, nobody told', () => {
    card({
      state: 'stopped',
      moving: false,
      standing: [halted],
      told: { configured: false, haltRepeatMinutes: 60, stallMinutes: 0, last: null },
    })
    const shown = screen.getByTestId('standing')
    expect(shown.dataset.kind).toBe('halted')
    expect(within(shown).getByRole('heading', { level: 2 }).textContent).toBe('Stopped')
    expect(screen.getByTestId('standing-actor').textContent).toContain('Waits for a person')
    expect(screen.getByTestId('standing-since').textContent).toMatch(/for 7 h 18 min/)

    const why = screen.getByTestId('standing-why').textContent ?? ''
    expect(why).toContain('Files or branches that only Ratchet writes were changed outside it, so it stopped all work.')
    expect(why).toContain(INTEGRATION)
    expect(screen.getByTestId('standing-said').textContent).toMatch(
      /Ratchet has said so 3 times; 26 cycles skipped, last/,
    )

    const steps = screen.getAllByTestId('remedy-step')
    expect(steps.map((step) => step.dataset.action)).toEqual(['restore-branch', 'unhalt', 'integration-adopt'])
    expect(screen.getAllByTestId('remedy-command').map((code) => code.textContent)).toEqual([
      `git update-ref ${INTEGRATION} ${FROM}`,
      'ratchet unhalt',
      `ratchet integration adopt ${TO}`,
    ])
    expect(screen.getByTestId('standing-told').textContent).toBe(NOBODY_TOLD_WORDS)
    // No button changes the run: the only buttons copy a command.
    expect(
      within(shown)
        .getAllByRole('button')
        .every((button) => button.getAttribute('aria-label') === 'Copy the command'),
    ).toBe(true)
  })

  it("the records are one tap away: the event in Activity, the question on Now; Ratchet's own words beside them", () => {
    card({ state: 'stopped', moving: false, standing: [halted], told: null })
    const records = screen.getByTestId('standing-records')
    expect(records.tagName).toBe('DETAILS')
    expect(within(records).getByText('What it rests on (3)')).toBeTruthy()
    const links = within(records)
      .getAllByRole('link')
      .map((link) => link.getAttribute('href'))
    expect(links).toEqual(['/p/demo/activity?seq=41', '/p/demo/now#question-E0003'])
    expect(records.textContent).toContain(`is ${TO}, expected ${FROM}`)
    expect(records.textContent).toContain(`integrity: ${INTEGRATION}`)
    // Told is unknown (the configuration could not be read): the row is left out rather than guessed.
    expect(screen.queryByTestId('standing-told-row')).toBeNull()
  })

  it('a copy puts the command on the clipboard as one line', async () => {
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    card({ state: 'stopped', moving: false, standing: [halted] })
    await fireEvent.click(screen.getAllByRole('button', { name: 'Copy the command' })[0] as HTMLElement)
    expect(writeText).toHaveBeenCalledWith(`git update-ref ${INTEGRATION} ${FROM}`)
  })

  it("a step shown in Ratchet's words is copied whole, with the project's own Ratchet line (RS-CMD)", async () => {
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    const line = ['node', '/opt/ratchet/bin/ratchet.mjs', '--repo', '/home/me/game']
    const named: Standing = {
      ...halted,
      remedy: [
        { action: 'restore', command: [...line, 'restore'], targets: [INTEGRATION] },
        { action: 'unhalt', command: [...line, 'unhalt'], targets: [] },
      ],
    }
    card({ state: 'stopped', moving: false, standing: [named] })
    expect(screen.getAllByTestId('remedy-command').map((code) => code.textContent)).toEqual([
      'ratchet restore',
      'ratchet unhalt',
    ])
    await fireEvent.click(screen.getAllByRole('button', { name: 'Copy the command' })[1] as HTMLElement)
    expect(writeText).toHaveBeenCalledWith('node /opt/ratchet/bin/ratchet.mjs --repo /home/me/game unhalt')
  })

  it('a spent budget: Ratchet goes on by itself, and when; nothing to do; the last notification', () => {
    card({
      state: 'held',
      moving: false,
      standing: [
        {
          ...halted,
          kind: 'budget-spent',
          cause: { code: 'budget', detail: null, records: [] },
          remedy: [],
          actor: { who: 'ratchet', at: iso(5 * HOUR) },
          said: { times: 0, lastAt: null, skippedCycles: 0 },
        },
      ],
      told: {
        configured: true,
        haltRepeatMinutes: 60,
        stallMinutes: 30,
        last: { at: iso(-2 * HOUR), event: 'halt', state: 'sent' },
      },
    })
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('Budget spent')
    expect(screen.getByTestId('standing-actor').textContent).toMatch(/Ratchet goes on by itself, in 5 h/)
    expect(screen.getByTestId('standing-remedy').textContent).toContain('Nothing to do: it ends by itself.')
    expect(screen.getByTestId('standing-told').textContent).toMatch(
      /A notification goes out when the run stops; the last one went out 2 h ago\./,
    )
    expect(screen.queryByTestId('standing-said')).toBeNull()
    expect(screen.queryByTestId('standing-records')).toBeNull()
  })

  it('nothing in the way: one line, moving, and whether a stop would tell anybody', () => {
    card({
      state: 'working',
      agents: 1,
      moving: true,
      standing: [],
      told: { configured: true, haltRepeatMinutes: 60, stallMinutes: 0, last: null },
    })
    expect(screen.getByTestId('standing').dataset.kind).toBe('moving')
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('No run blockers')
    expect(screen.getByTestId('standing-told').textContent).toBe(
      'A notification goes out when the run stops; none has gone out yet.',
    )
    expect(screen.queryByTestId('standing-why')).toBeNull()
  })

  it('planning refused while the run moves: said so; a second standing folded below the first', () => {
    const refused: Standing = {
      ...halted,
      kind: 'planning-refused',
      cause: { code: 'plan-refused', detail: null, records: [] },
      remedy: [{ action: 'answer', command: null, targets: ['E0009'] }],
      said: { times: 0, lastAt: null, skippedCycles: 0 },
    }
    const spent: Standing = {
      ...refused,
      kind: 'budget-spent',
      cause: { code: 'budget', detail: null, records: [] },
      remedy: [],
      actor: { who: 'ratchet', at: null },
    }
    card({ state: 'working', moving: true, standing: [refused, spent] })
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('Planning refused')
    expect(screen.getByText('The tasks there are go on; only planning stands.')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Answer the question' }).getAttribute('href')).toBe(
      '/p/demo/now#question-E0009',
    )
    const also = screen.getByTestId('standing-also')
    expect([also.tagName, also.dataset.kind]).toEqual(['DETAILS', 'budget-spent'])
    expect(also.querySelector('summary')?.textContent).toMatch(/Budget spent\s*· Ratchet goes on by itself/)
  })

  it('a step a button of the Supervisor panel already does links to it, only while the button is offered', () => {
    const view = card({ state: 'stopped', moving: false, standing: [halted] }, ['unhalt'])
    const ways = screen.getAllByTestId('remedy-button')
    expect(ways).toHaveLength(1)
    expect(ways[0]?.closest('li')?.dataset.action).toBe('unhalt')
    expect(ways[0]?.textContent).toBe('Or press Restart the run in the Supervisor panel.')
    expect(
      within(ways[0] as HTMLElement)
        .getByRole('link')
        .getAttribute('href'),
    ).toBe('#run-controls')
    view.unmount()
    card({ state: 'stopped', moving: false, standing: [halted] })
    expect(screen.queryByTestId('remedy-button')).toBeNull()
  })
})

describe('the alerts strip leaves to the standing what it states (RS-2)', () => {
  it('the stop and the hold are not said twice; the other alerts stay', () => {
    const alert = (kind: 'stopped' | 'held' | 'suite-failing') => ({
      id: `${kind}:1`,
      kind,
      lane: 'you' as const,
      since: iso(-60_000),
      taskId: null,
      questionId: null,
      detail: null,
    })
    render(AlertsStrip, {
      props: { alerts: [alert('stopped'), alert('held'), alert('suite-failing')], stated: ['stopped', 'held'] },
    })
    expect(screen.queryByTestId('alert-stopped')).toBeNull()
    expect(screen.queryByTestId('alert-held')).toBeNull()
    expect(screen.getByTestId('alert-suite-failing')).toBeTruthy()
  })
})

describe('the changed files are named only for an outside change', () => {
  it('a paused run rests on PAUSE, a stuck one on the lock: records, not changes, so Why does not list them', () => {
    const paused: Standing = {
      ...halted,
      kind: 'paused',
      cause: { code: 'person', detail: null, records: [{ kind: 'file', id: 'PAUSE', label: 'PAUSE', at: null }] },
    }
    render(StandingCard, {
      props: { projectId: 'demo', run: runState({ state: 'paused', moving: false, standing: [paused] }) },
    })
    expect(screen.getByTestId('standing-why').textContent).not.toContain('PAUSE')
    expect(screen.getByTestId('standing-records').textContent).toContain('PAUSE')
  })
})

describe('RS-1 S2: a stall says why in the owner’s words (lane R)', () => {
  it('names the ready task, the blocked one it waits for and the question, ids as they are', () => {
    const stall: Standing = {
      kind: 'stalled',
      since: iso(-HOUR),
      cause: {
        code: 'stall',
        detail: '1 ready; nothing-eligible',
        records: [
          { kind: 'task', id: 'sum', label: 'ready', at: null },
          { kind: 'task', id: 'add', label: 'blocked-report', at: null },
          { kind: 'question', id: 'E0001', label: 'task-blocked', at: null },
        ],
      },
      remedy: [{ action: 'answer', command: ['ratchet', 'decide', 'E0001', '<answer>'], targets: ['E0001'] }],
      actor: { who: 'person', at: null },
      said: { times: 0, lastAt: null, skippedCycles: 0 },
    }
    card({ state: 'idle', standing: [stall], moving: false })
    expect(screen.getByTestId('standing-stall-why').textContent).toBe(
      'sum waits for add, which waits for your answer (E0001).',
    )
  })
})

describe('RS-1 S7 held: the why names the work no task made (lane R, RS38-M1)', () => {
  it('the commit, its subject and author, and that trust took it in unchecked', () => {
    const held: Standing = {
      kind: 'held',
      since: iso(-HOUR),
      cause: {
        code: 'foreign',
        detail: 'the regression baseline of 6834581 is fail: exit code 1',
        records: [
          { kind: 'event', id: '12', label: 'batch.result', at: null },
          {
            kind: 'commit',
            id: 'd21bad8f4fefa000fdf463e40d887349f388c952',
            label: 'mul by hand by Sandbox Human',
            at: null,
          },
          { kind: 'event', id: '9', label: 'integration.accepted', at: null },
        ],
      },
      remedy: [{ action: 'sync', command: ['ratchet', 'sync'], targets: [] }],
      actor: { who: 'person', at: null },
      said: { times: 0, lastAt: null, skippedCycles: 0 },
    }
    card({ state: 'held', standing: [held], moving: false })
    expect(screen.getByTestId('standing-foreign-why').textContent).toBe(
      'd21bad8f (mul by hand by Sandbox Human) is not the work of a task; ratchet trust took it in unchecked.',
    )
  })
})

describe("lane F on lane Q's s7-foreign-held: a suite held on work no task made", () => {
  const heldOnForeign: Standing = {
    ...halted,
    kind: 'held',
    cause: {
      code: 'foreign',
      detail: null,
      records: [{ kind: 'commit', id: 'd'.repeat(40), label: 'mul by hand by Sandbox Human', at: null }],
    },
    remedy: [{ action: 'repair', command: null, targets: [] }],
    said: { times: 0, lastAt: null, skippedCycles: 0 },
  }
  const waiting = {
    ref: 'refs/heads/ratchet/foreign/1',
    commit: 'e'.repeat(40),
    subject: null,
    author: null,
    at: null,
    how: 'suite' as const,
    adoptedAt: null,
    remedy: [],
    waits: true,
  }

  it('links Review only while set-aside work waits there; held in the suite, its commit is in the records', () => {
    const view = card({ state: 'held', moving: false, standing: [heldOnForeign], foreign: [] })
    expect(screen.queryByTestId('standing-set-aside')).toBeNull()
    expect(screen.getByTestId('standing-records').textContent).toContain('mul by hand by Sandbox Human')
    view.unmount()
    card({ state: 'held', moving: false, standing: [heldOnForeign], foreign: [waiting] })
    expect(screen.getByTestId('standing-set-aside').getAttribute('href')).toBe('/p/demo/review#set-aside')
  })

  it("the Supervisor panel says the hold the standing covers in the standing's words, who must act included", async () => {
    const { default: SupervisorPanel } = await import('../../src/routes/now/SupervisorPanel.svelte')
    const { supervisor } = await import('../fixtures/project-view.ts')
    render(SupervisorPanel, {
      props: {
        projectId: 'demo',
        supervisor: supervisor({ holds: [{ kind: 'baseline', reason: null, since: null }] } as never),
        activities: [],
        actions: { catalogue: {}, problem: null, available: () => null },
        standing: [heldOnForeign],
      },
    })
    expect(screen.getByTestId('supervisor-hold').textContent?.replace(/\s+/g, ' ').trim()).toBe(
      "New work is held: the project's tests fail because of work no task made. Waits for a person.",
    )
  })
})
