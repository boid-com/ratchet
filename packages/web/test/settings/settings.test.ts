import {
  type ActionSpec,
  CONFIG_KEY_WORDS,
  type Command,
  type JournalEvent,
  NOBODY_TOLD_WORDS,
  NOTIFY_SET_WORDS,
  type OtherLimit,
  SETTING_MISSING_WORDS,
  SETTING_WHAT_WORDS,
  type SettingField,
} from '@ratchet-ui/shared'
import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { tick } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AccessPanel from '../../src/routes/settings/AccessPanel.svelte'
import { budgetDay, budgetUsed, distributionWords, sizeWords, valueWords } from '../../src/routes/settings/format.ts'
import HistoryPanel from '../../src/routes/settings/HistoryPanel.svelte'
import NotifyStatus from '../../src/routes/settings/NotifyStatus.svelte'
import OtherLimits from '../../src/routes/settings/OtherLimits.svelte'
import ScheduleControls from '../../src/routes/settings/ScheduleControls.svelte'
import SettingRow from '../../src/routes/settings/SettingRow.svelte'
import { SettingsData } from '../../src/routes/settings/settings.svelte.ts'

const CONFIG_SET: ActionSpec = {
  name: 'config.set',
  label: 'Change setting',
  lock: 'no-lock',
  capability: null,
  consequence: 'Applies from the next cycle.',
  confirm: false,
  available: true,
  unavailableReason: null,
}

function field(over: Partial<SettingField> = {}): SettingField {
  return {
    key: 'limits.attemptSeconds',
    value: 2700,
    isDefault: false,
    lastChange: null,
    pending: false,
    observed: null,
    missing: null,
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
      if (body) posted.push(body)
      const command: Partial<Command> = {
        id: 'c1',
        projectId: 'p',
        action: 'config.set',
        params: body?.params ?? {},
        targets: [{ kind: 'config', id: 'limits.attemptSeconds' }],
        state: 'queued',
        createdAt: '2026-11-19T00:00:00.000Z',
        result: null,
        position: null,
        waitingFor: null,
      }
      return new Response(JSON.stringify(command), { status: 202, headers: { 'content-type': 'application/json' } })
    }),
  )
})
afterEach(() => vi.unstubAllGlobals())

const row = (over: Partial<SettingField> = {}, extra: Record<string, unknown> = {}) =>
  render(SettingRow, { projectId: 'p', field: field(over), runners: ['local', 'judge'], spec: CONFIG_SET, ...extra })

describe('a setting row (WP G2 = B7, SET-1)', () => {
  it('names the setting in words with its key, shows the value in force, and offers Save only once changed', async () => {
    row({ lastChange: { at: '2026-11-19T00:00:00.000Z', by: 'lead', journalSeq: 3, fromFile: false } })
    const el = screen.getByTestId('setting-limits-attemptSeconds')
    expect(el.textContent).toContain('Time limit of one try')
    expect(el.textContent).toContain('limits.attemptSeconds')
    expect(screen.getByTestId('setting-limits-attemptSeconds-status').textContent).toContain('In force: 45 min')
    expect(screen.getByTestId('setting-limits-attemptSeconds-status').textContent).toContain('changed by lead')
    expect(screen.queryByTestId('setting-limits-attemptSeconds-save-press')).toBeNull()
  })

  it('G2.1 Save issues exactly one config.set with the typed value; Ratchet’s bounds are checked first', async () => {
    row()
    const input = screen.getByTestId('setting-limits-attemptSeconds-value')
    await fireEvent.input(input, { target: { value: '0' } })
    expect(screen.getByTestId('setting-limits-attemptSeconds-status').textContent).toContain(
      'The smallest value Ratchet accepts is 1.',
    )
    expect((screen.getByTestId('setting-limits-attemptSeconds-save-press') as HTMLButtonElement).disabled).toBe(true)
    await fireEvent.input(input, { target: { value: '12.5' } })
    expect(screen.getByTestId('setting-limits-attemptSeconds-status').textContent).toContain('Enter a whole number.')
    await fireEvent.input(input, { target: { value: '3600' } })
    expect(screen.getByTestId('setting-limits-attemptSeconds').textContent).toContain('= 1 h')
    await fireEvent.click(screen.getByTestId('setting-limits-attemptSeconds-save-press'))
    await tick()
    expect(posted).toEqual([{ action: 'config.set', params: { key: 'limits.attemptSeconds', value: 3600 } }])
  })

  it('G2.1 a change not yet read by a cycle says it applies from the next cycle, and who made it', () => {
    row({
      value: 3600,
      pending: true,
      lastChange: { at: '2026-11-19T00:00:00.000Z', by: 'ui:owner', journalSeq: 9, fromFile: false },
    })
    const status = screen.getByTestId('setting-limits-attemptSeconds-status')
    expect(within(status).getByTestId('setting-limits-attemptSeconds-pending').textContent).toBe(
      'Applies from the next cycle',
    )
    expect(status.textContent).toContain('changed by owner, in this interface')
  })

  it('a whole-file change waiting for a cycle is said quietly on the row', () => {
    row({ pending: true, lastChange: { at: '2026-11-19T00:00:00.000Z', by: null, journalSeq: 1, fromFile: true } })
    expect(screen.queryByTestId('setting-limits-attemptSeconds-pending')).toBeNull()
    expect(screen.getByTestId('setting-limits-attemptSeconds-status').textContent).toContain(
      'From the next cycle: 45 min',
    )
  })

  it('G2.4 a time limit shows what was observed against it in words', () => {
    row({
      observed: {
        what: 'try',
        count: 152,
        p50: 385,
        p90: 960,
        max: 1800,
        atLimit: 0,
        edges: [0, 1800, 3600],
        counts: [150, 2],
      },
      value: 3600,
    })
    expect(screen.getByTestId('setting-limits-attemptSeconds-observed').textContent).toContain(
      '152 tries: half took under 6 min 25 s, 9 in 10 under 16 min, the longest 30 min; none reached the limit.',
    )
  })

  it('roles: a runner is chosen from the defined runners', async () => {
    render(SettingRow, {
      projectId: 'p',
      field: field({ key: 'roles.planner', value: 'judge' }),
      runners: ['local', 'judge'],
      spec: CONFIG_SET,
    })
    const select = screen.getByTestId('setting-roles-planner-value') as HTMLSelectElement
    expect(select.value).toBe('judge')
    await fireEvent.change(select, { target: { value: '' } })
    await fireEvent.click(screen.getByTestId('setting-roles-planner-save-press'))
    await tick()
    expect(posted.at(-1)).toEqual({ action: 'config.set', params: { key: 'roles.planner', value: null } })
  })

  it('worker runners: at least one must stay chosen; one added goes at the end', async () => {
    render(SettingRow, {
      projectId: 'p',
      field: field({ key: 'roles.worker', value: ['local'] }),
      runners: ['local', 'judge'],
      spec: CONFIG_SET,
    })
    const ladder = screen.getByTestId('setting-roles-worker-value')
    await fireEvent.click(within(ladder).getByRole('button', { name: 'Remove local' }))
    expect(screen.getByTestId('setting-roles-worker-status').textContent).toContain('Choose at least one runner.')
    await fireEvent.change(within(ladder).getByTestId('ladder-add-choice'), { target: { value: 'judge' } })
    await fireEvent.click(within(ladder).getByTestId('ladder-add'))
    await fireEvent.click(screen.getByTestId('setting-roles-worker-save-press'))
    await tick()
    expect(posted.at(-1)).toEqual({ action: 'config.set', params: { key: 'roles.worker', value: ['judge'] } })
  })

  it('worker runners are a ladder: the order is shown and set, never changed by editing (lane R review, item 5)', async () => {
    render(SettingRow, {
      projectId: 'p',
      field: field({ key: 'roles.worker', value: ['local', 'judge'] }),
      runners: ['local', 'judge', 'big'],
      spec: CONFIG_SET,
    })
    const ladder = screen.getByTestId('setting-roles-worker-value')
    const steps = () =>
      within(ladder)
        .getAllByTestId('ladder-step')
        .map((step) => step.dataset.runner)
    expect(steps()).toEqual(['local', 'judge'])
    expect(within(ladder).getAllByTestId('ladder-step')[0]?.textContent).toContain('First')
    // Removing the first and adding it back puts it last: the editor shows that it is now second.
    await fireEvent.click(within(ladder).getByRole('button', { name: 'Remove local' }))
    await fireEvent.change(within(ladder).getByTestId('ladder-add-choice'), { target: { value: 'local' } })
    await fireEvent.click(within(ladder).getByTestId('ladder-add'))
    expect(steps()).toEqual(['judge', 'local'])
    await fireEvent.click(within(ladder).getByRole('button', { name: 'Move local earlier' }))
    expect(steps()).toEqual(['local', 'judge'])
    expect(screen.queryByTestId('setting-roles-worker-save-press')).toBeNull() // back to the value in force
    await fireEvent.click(within(ladder).getByRole('button', { name: 'Move local later' }))
    await fireEvent.click(screen.getByTestId('setting-roles-worker-save-press'))
    await tick()
    expect(posted.at(-1)).toEqual({ action: 'config.set', params: { key: 'roles.worker', value: ['judge', 'local'] } })
  })

  it('an observed project shows the ladder without controls', () => {
    render(SettingRow, {
      projectId: 'p',
      field: field({ key: 'roles.worker', value: ['local', 'judge'] }),
      runners: ['local', 'judge', 'big'],
      spec: { ...CONFIG_SET, available: false, unavailableReason: 'observe-only' },
    })
    const ladder = screen.getByTestId('setting-roles-worker-value')
    expect(within(ladder).getAllByTestId('ladder-step')).toHaveLength(2)
    expect(within(ladder).queryAllByRole('button')).toEqual([])
    expect(within(ladder).queryByTestId('ladder-add-choice')).toBeNull()
  })

  it('UX-3 Enter saves a changed number, Escape puts the value in force back', async () => {
    row()
    const input = screen.getByTestId('setting-limits-attemptSeconds-value') as HTMLInputElement
    await fireEvent.input(input, { target: { value: '1800' } })
    await fireEvent.keyDown(input, { key: 'Escape' })
    expect(input.value).toBe('2700')
    expect(screen.queryByTestId('setting-limits-attemptSeconds-save-press')).toBeNull()
    await fireEvent.input(input, { target: { value: '1800' } })
    await fireEvent.keyDown(input, { key: 'Enter' })
    await tick()
    expect(posted).toEqual([{ action: 'config.set', params: { key: 'limits.attemptSeconds', value: 1800 } }])
  })

  it('observe-only: the control is disabled and nothing can be saved', () => {
    row({}, { spec: { ...CONFIG_SET, available: false, unavailableReason: 'observe-only' } })
    expect((screen.getByTestId('setting-limits-attemptSeconds-value') as HTMLInputElement).disabled).toBe(true)
    expect(screen.queryByTestId('setting-limits-attemptSeconds-save-press')).toBeNull()
  })
})

describe('what Ratchet does when something goes wrong, and who is told (RS-3)', () => {
  it('a choice says what the option does, names each choice with its meaning, and Save sends the one picked', async () => {
    row({ key: 'limits.onOutsideEdit', value: 'halt' })
    expect(screen.getByTestId('setting-limits-onOutsideEdit-what').textContent).toBe(
      SETTING_WHAT_WORDS['limits.onOutsideEdit'],
    )
    const group = screen.getByRole('radiogroup', { name: CONFIG_KEY_WORDS['limits.onOutsideEdit'] })
    const stop = within(group).getByRole('radio', { name: /^Stop/ }) as HTMLInputElement
    const restore = within(group).getByRole('radio', { name: /^Restore/ }) as HTMLInputElement
    expect(stop.checked).toBe(true)
    expect(restore.parentElement?.textContent).toContain('the changed file is kept aside')
    expect(screen.getByTestId('setting-limits-onOutsideEdit-status').textContent).toContain('In force: Stop')
    expect(screen.queryByTestId('setting-limits-onOutsideEdit-save-press')).toBeNull()

    await fireEvent.click(restore)
    await fireEvent.click(screen.getByTestId('setting-limits-onOutsideEdit-save-press'))
    await tick()
    expect(posted).toEqual([{ action: 'config.set', params: { key: 'limits.onOutsideEdit', value: 'restore' } }])
  })

  it('an option the Ratchet running the cycles lacks is shown and said so, and offers no change', () => {
    row({ key: 'goalClaims.mode', value: 'off', isDefault: true, missing: 'plan.claims' })
    const radios = within(screen.getByRole('radiogroup')).getAllByRole('radio') as HTMLInputElement[]
    expect(radios).toHaveLength(2)
    for (const radio of radios) expect(radio.disabled).toBe(true)
    expect(screen.getByTestId('setting-goalClaims-mode-missing').textContent).toBe(SETTING_MISSING_WORDS)
    expect(screen.queryByTestId('setting-goalClaims-mode-save-press')).toBeNull()
  })

  it('a count is bounded as Ratchet bounds it', async () => {
    row({ key: 'plan.maxRefusedPlans', value: 3 })
    await fireEvent.input(screen.getByTestId('setting-plan-maxRefusedPlans-value'), { target: { value: '11' } })
    expect(screen.getByTestId('setting-plan-maxRefusedPlans-status').textContent).toContain(
      'The largest value Ratchet accepts is 10.',
    )
  })

  it('says plainly when nobody is told, with the command that sets a notification to copy', () => {
    const ratchetLine = { argv: ['node', '/r/ratchet.mjs', '--repo', '/p'], line: 'node /r/ratchet.mjs --repo /p' }
    render(NotifyStatus, { configured: false, told: null, ratchetLine })
    expect(screen.getByTestId('notify-none').textContent).toBe(NOBODY_TOLD_WORDS)
    // RS-CMD: the project's own Ratchet line, never a bare `ratchet` that may not be this run's release.
    expect(screen.getByTestId('notify-command').textContent).toContain(
      `node /r/ratchet.mjs --repo /p config set notify.cmd '"<your command>"'`,
    )
    expect(screen.queryByTestId('notify-set')).toBeNull()
  })

  it('says a notification is set, never what it is, and when the last went out and whether it worked', () => {
    const told = {
      configured: true,
      haltRepeatMinutes: 30,
      stallMinutes: 0,
      last: { at: new Date(Date.now() - 5 * 60_000).toISOString(), event: 'halt.reminder', state: 'fail' },
    }
    const view = render(NotifyStatus, { configured: true, told })
    expect(screen.getByTestId('notify-set').textContent).toBe(NOTIFY_SET_WORDS)
    expect(screen.getByTestId('notify-last').textContent).toMatch(
      /^\s*The last went out 5 min ago: the run is still stopped; the command failed\.\s*$/,
    )
    expect(screen.queryByTestId('notify-command')).toBeNull()
    view.unmount()

    render(NotifyStatus, { configured: true, told: { ...told, last: null } })
    expect(screen.getByTestId('notify-last').textContent).toContain(
      'No notification has gone out in the journal this server holds.',
    )
  })
})

describe('settings words', () => {
  it('reads values by kind', () => {
    expect(valueWords('seconds', 2700)).toBe('45 min')
    expect(valueWords('minutes', 90)).toBe('1 h 30 min')
    expect(valueWords('usd', 20)).toBe('US$20')
    expect(valueWords('switch', false)).toBe('off')
    expect(valueWords('runner', null)).toBe('none')
    expect(valueWords('runners', ['a', 'b'])).toBe('a, then b')
  })

  it('says a review distribution with its own noun', () => {
    expect(
      distributionWords({
        what: 'review',
        count: 3,
        p50: 60,
        p90: 120,
        max: 120,
        atLimit: 0,
        edges: [0, 120],
        counts: [3],
      }),
    ).toBe('3 reviews: half took under 1 min, 9 in 10 under 2 min, the longest 2 min; none reached the limit.')
  })

  it('rounds a bound up to the unit it is said in, so it holds (1.6 s is “under 2 s”), and the longest to the nearest', () => {
    expect(
      distributionWords({
        what: 'suite',
        count: 2,
        p50: 1.6,
        p90: 612.4,
        max: 612.4,
        atLimit: 0,
        edges: [0, 700],
        counts: [2],
      }),
    ).toBe(
      '2 runs of the full suite: half took under 2 s, 9 in 10 under 11 min, the longest 10 min; none reached the limit.',
    )
    // Lane R: a run shorter than half a second is "under 1 s", never "the longest 0 s".
    expect(
      distributionWords({
        what: 'try',
        count: 1,
        p50: 0.3,
        p90: 0.3,
        max: 0.3,
        atLimit: 0,
        edges: [0, 1],
        counts: [1],
      }),
    ).toBe('1 try: half took under 1 s, 9 in 10 under 1 s, the longest under 1 s; none reached the limit.')
  })

  it('says a cycle distribution with its own noun', () => {
    expect(
      distributionWords({
        what: 'cycle',
        count: 1,
        p50: 60,
        p90: 60,
        max: 60,
        atLimit: 1,
        edges: [0, 60],
        counts: [1],
      }),
    ).toBe('1 working cycle: half took under 1 min, 9 in 10 under 1 min, the longest 1 min; 1 reached the limit.')
  })
})

describe('settings live refetch (P2)', () => {
  const event = (seq: number, type: string, extra: Record<string, unknown> = {}): JournalEvent => ({
    seq,
    ts: '2026-11-19T00:00:00.000Z',
    type,
    ...extra,
  })

  it('fetches again after a setting change, a cycle start or a finished try, not after other events', () => {
    const data = new SettingsData('p')
    const load = vi.spyOn(data, 'load').mockResolvedValue()
    data.observe([event(1, 'tick.idle')])
    data.observe([event(1, 'tick.idle'), event(2, 'note.added')])
    expect(load).not.toHaveBeenCalled()
    data.observe([event(2, 'note.added'), event(3, 'human.action', { action: 'config', key: 'parallel.max' })])
    expect(load).toHaveBeenCalledTimes(1)
    data.observe([event(4, 'tick.start', { tick: 2 })])
    expect(load).toHaveBeenCalledTimes(2)
    data.observe([event(5, 'attempt.end', { ms: 1 })])
    expect(load).toHaveBeenCalledTimes(3)
  })
})

describe('starting and stopping the schedule (SET-4)', () => {
  const schedule = (name: 'schedule.start' | 'schedule.stop', available = true): ActionSpec => ({
    ...CONFIG_SET,
    name,
    label: name === 'schedule.start' ? 'Start the schedule' : 'Stop the schedule',
    confirm: true,
    consequence:
      name === 'schedule.start' ? 'A cycle starts on its own every interval.' : 'No cycle starts on its own.',
    available,
    unavailableReason: available ? null : 'observe-only',
  })

  it('without a schedule: Start with the interval, after confirming; a wrong interval holds it', async () => {
    const onchanged = vi.fn()
    render(ScheduleControls, {
      projectId: 'p',
      unit: null,
      start: schedule('schedule.start'),
      stop: schedule('schedule.stop'),
      onchanged,
    })
    expect(screen.queryByTestId('schedule-stop-press')).toBeNull()
    const interval = screen.getByTestId('schedule-interval')
    await fireEvent.input(interval, { target: { value: '30' } })
    expect(screen.getByText(/Choose whole seconds from 60/)).toBeTruthy()
    expect((screen.getByTestId('schedule-start-press') as HTMLButtonElement).disabled).toBe(true)
    await fireEvent.input(interval, { target: { value: '3600' } })
    await fireEvent.click(screen.getByTestId('schedule-start-press'))
    expect(posted).toEqual([]) // it asks first
    expect(screen.getByRole('dialog').textContent).toContain('A cycle starts on its own every interval.')
    await fireEvent.click(screen.getByTestId('confirm-button'))
    await tick()
    expect(posted).toEqual([{ action: 'schedule.start', params: { intervalSec: 3600 } }])
  })

  it('left empty, Start uses Ratchet’s default; with a schedule only Stop is offered; observed: neither', async () => {
    const view = render(ScheduleControls, {
      projectId: 'p',
      unit: null,
      start: schedule('schedule.start'),
      stop: schedule('schedule.stop'),
      onchanged: () => {},
    })
    await fireEvent.click(screen.getByTestId('schedule-start-press'))
    await fireEvent.click(screen.getByTestId('confirm-button'))
    await tick()
    expect(posted).toEqual([{ action: 'schedule.start', params: {} }])
    await view.rerender({ unit: 'ratchet-tick-p.service' })
    expect(screen.queryByTestId('schedule-start-press')).toBeNull()
    expect(screen.getByTestId('schedule-stop-press')).toBeTruthy()
    await view.rerender({ stop: schedule('schedule.stop', false) })
    expect(screen.queryByTestId('schedule-stop-press')).toBeNull()
  })
})

describe('the cloud model budget beside its limits (lane R audit, SET-1)', () => {
  it("says what was used on Ratchet's budget day, for the two budget limits only", () => {
    const today = { day: '2026-11-19', calls: 42, usd: 12.5 }
    expect(budgetUsed(today, 'budget.frontier.maxCallsPerDay')).toBe(
      'Used so far on 19 Nov (Ratchet’s budget day, in UTC): 42 calls',
    )
    expect(budgetUsed(today, 'budget.frontier.maxUsdPerDay')).toBe(
      'Used so far on 19 Nov (Ratchet’s budget day, in UTC): US$12.5',
    )
    expect(budgetUsed({ day: null, calls: 1, usd: 0 }, 'budget.frontier.maxCallsPerDay')).toBe(
      'Used so far today: 1 call',
    )
    expect(budgetUsed(today, 'limits.attemptSeconds')).toBeNull()
    expect(budgetUsed(null, 'budget.frontier.maxCallsPerDay')).toBeNull()
  })
})

describe('dates in the product’s own form (follow-up item 3)', () => {
  it('writes Ratchet’s budget day as a day, in UTC, never as a raw date', () => {
    expect(budgetDay('2026-11-19')).toBe('19 Nov')
    expect(budgetDay('2026-01-01')).toBe('1 Jan')
    // Something that is not a date is shown as Ratchet wrote it, not as "Invalid Date".
    expect(budgetDay('someday')).toBe('someday')
  })
})

describe('the full suite’s limit with what this server timed (SET-1, follow-up item 1)', () => {
  const SINCE = '2026-11-18T22:49:19.000Z'
  function limits(suite: Partial<OtherLimit>): OtherLimit[] {
    return [
      { key: 'verification.timeoutSec', seconds: 1200, observed: null, stopped: null, timedSince: null },
      {
        key: 'project.regression.timeoutSec',
        seconds: 1800,
        observed: null,
        stopped: null,
        timedSince: SINCE,
        ...suite,
      },
      {
        key: 'monitor.stallSeconds',
        seconds: 2400,
        observed: null,
        stopped: { count: 0, last: null },
        timedSince: null,
      },
    ]
  }
  const words = () => screen.getByTestId('limit-suite-times').textContent?.replace(/\s+/g, ' ').trim() ?? ''

  it('draws the runs it timed beside the limit, and says they are this server’s timing', () => {
    render(OtherLimits, {
      projectId: 'p',
      limits: limits({
        observed: {
          what: 'suite',
          count: 3,
          p50: 600,
          p90: 1500,
          max: 1500,
          atLimit: 0,
          edges: Array.from({ length: 13 }, (_, i) => i * 150),
          counts: [0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 1, 0],
        },
      }),
    })
    expect(screen.getByTestId('limit-project-regression-timeoutSec-observed').textContent).toContain(
      '3 runs of the full suite: half took under 10 min',
    )
    expect(words()).toMatch(/^Timed by this server, which has watched since .+\. Ratchet records no length/)
    // The watch start is a time in the product's form, the full time on hover.
    const time = screen.getByTestId('limit-suite-times').querySelector('time')
    expect(time?.getAttribute('datetime')).toBe(SINCE)
    expect(time?.getAttribute('title')).toMatch(/2026/)
    expect(time?.textContent).not.toMatch(/GMT|2026/)
  })

  it('says plainly that none has been timed yet, and why', () => {
    render(OtherLimits, { projectId: 'p', limits: limits({}) })
    expect(screen.queryByTestId('limit-project-regression-timeoutSec-observed')).toBeNull()
    expect(words()).toMatch(
      /^No run of the full suite has ended since .+, when this server began watching\. Ratchet records no length for a baseline or batched run, so only the runs this server saw running are timed\.$/,
    )
  })

  it('without history of the project it says it has timed none', () => {
    render(OtherLimits, { projectId: 'p', limits: limits({ timedSince: null }) })
    expect(words()).toMatch(/^This server keeps no history of this project, so it has timed no run of the full suite\./)
    // The other limits keep their own lines.
    expect(screen.getByTestId('limit-monitor-stallSeconds-stopped').textContent).toContain('No worker was stopped')
  })
})

describe('signing out (SEC-1, lane R: no control signed out)', () => {
  function serve(
    me: { user: string; loginRequired: boolean; authenticated: boolean; observeOnly?: boolean },
    logout = 200,
  ) {
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        calls.push(
          `${init?.method ?? 'GET'} ${String(url)} ${init?.method === 'POST' ? (new Headers(init.headers).get('x-ratchet-ui') ?? '') : ''}`.trim(),
        )
        const body =
          String(url) === '/api/me'
            ? { observeOnly: false, ...me }
            : logout === 200
              ? { ok: true }
              : { error: { code: 'internal', message: 'it broke' } }
        return new Response(JSON.stringify(body), {
          status: String(url) === '/api/me' ? 200 : logout,
          headers: { 'content-type': 'application/json' },
        })
      }),
    )
    return calls
  }

  it('with a login required and this browser signed in, Sign out ends the sign-in and goes to the login page', async () => {
    const calls = serve({ user: 'owner', loginRequired: true, authenticated: true })
    const leave = vi.fn()
    render(AccessPanel, { leave })
    const button = await screen.findByTestId('sign-out')
    expect(screen.getByTestId('access-session').textContent).toContain('ends the sign-in here only')
    await fireEvent.click(button)
    await vi.waitFor(() => expect(leave).toHaveBeenCalledWith('/login'))
    expect(calls).toEqual(['GET /api/me', 'POST /api/logout 1'])
  })

  it('says so, and stays, when the server does not sign out', async () => {
    serve({ user: 'owner', loginRequired: true, authenticated: true }, 500)
    const leave = vi.fn()
    render(AccessPanel, { leave })
    await fireEvent.click(await screen.findByTestId('sign-out'))
    expect((await screen.findByTestId('sign-out-problem')).textContent).toContain('Not signed out')
    expect(leave).not.toHaveBeenCalled()
  })

  it('offers no Sign out where no login is required', async () => {
    serve({ user: 'owner', loginRequired: false, authenticated: true })
    render(AccessPanel, {})
    await screen.findByTestId('access-login')
    expect(screen.queryByTestId('sign-out')).toBeNull()
  })

  it('says whether the server only watches its projects (--observe-only)', async () => {
    serve({ user: 'owner', loginRequired: true, authenticated: true, observeOnly: true })
    const { unmount } = render(AccessPanel, {})
    expect((await screen.findByTestId('access-observe-only')).textContent).toMatch(
      /^\s*Only watched: the server was started with --observe-only, so it runs no Ratchet command on any project/,
    )
    unmount()
    serve({ user: 'owner', loginRequired: true, authenticated: true, observeOnly: false })
    render(AccessPanel, {})
    expect((await screen.findByTestId('access-observe-only')).textContent?.trim()).toBe(
      'Each observed or operated, as its mode says.',
    )
  })
})

describe('how long this server keeps history (follow-up item 5, with lane F)', () => {
  const RETENTION = {
    keepDays: 30,
    defaultDays: 30,
    projects: [{ projectId: 'p', startsAt: '2026-11-18T21:24:00.000Z', bytes: 12.4 * 1024 * 1024 }],
    prunedAt: '2026-11-19T08:00:00.000Z',
  }
  function serve(answer: { status: number; body: unknown } = { status: 200, body: RETENTION }) {
    const puts: unknown[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as { keepDays: number | null }
          puts.push(body)
          if (body.keepDays === 0)
            return Response.json(
              { error: { code: 'invalid', message: 'Keep history for 1 to 3650 days, or keep everything.' } },
              { status: 400 },
            )
          return Response.json({ ...RETENTION, keepDays: body.keepDays })
        }
        return Response.json(answer.body, { status: answer.status })
      }),
    )
    return puts
  }
  const days = () => screen.getByTestId('retention-days') as HTMLInputElement
  const save = () => screen.getByTestId('retention-save') as HTMLButtonElement

  it('shows the setting, where this project’s history starts and its size; Save waits for a change', async () => {
    serve()
    render(HistoryPanel, { projectId: 'p' })
    await vi.waitFor(() => expect(days().value).toBe('30'))
    expect(screen.getByTestId('retention-project').textContent).toContain('takes about 12.4 MB')
    expect(screen.getByTestId('retention-meaning').textContent).toContain('History older than 30 days is let go')
    expect(screen.getByTestId('retention-project').querySelector('time')?.getAttribute('datetime')).toBe(
      '2026-11-18T21:24:00.000Z',
    )
    expect(save().disabled).toBe(true)
    expect(sizeWords(500)).toBe('under 1 KB')
    expect(sizeWords(640 * 1024)).toBe('640 KB')
    expect(sizeWords(1.2 * 1024 ** 3)).toBe('1.2 GB')
  })

  it('more days, or keeping everything, saves at once', async () => {
    const puts = serve()
    render(HistoryPanel, { projectId: 'p' })
    await vi.waitFor(() => expect(days().value).toBe('30'))
    await fireEvent.input(days(), { target: { value: '90' } })
    await fireEvent.click(save())
    await vi.waitFor(() => expect(puts).toEqual([{ keepDays: 90 }]))
    await vi.waitFor(() => expect(save().disabled).toBe(true))
    await fireEvent.click(screen.getByTestId('retention-everything'))
    await fireEvent.click(save())
    await vi.waitFor(() => expect(puts).toEqual([{ keepDays: 90 }, { keepDays: null }]))
    await vi.waitFor(() => expect(screen.getByTestId('retention-meaning').textContent).toContain('Everything is kept'))
    // Nothing to forget: no confirmation was asked for.
    expect((screen.getByTestId('retention-confirm') as HTMLDialogElement).open).toBe(false)
  })

  it('fewer days asks first, saying it cannot be undone; Cancel sends nothing', async () => {
    const puts = serve()
    render(HistoryPanel, { projectId: 'p' })
    await vi.waitFor(() => expect(days().value).toBe('30'))
    await fireEvent.input(days(), { target: { value: '7' } })
    const dialog = screen.getByTestId('retention-confirm') as HTMLDialogElement
    expect(dialog.open).toBe(false)
    await fireEvent.click(save())
    expect(dialog.open).toBe(true)
    expect(screen.getByTestId('confirm-consequence').textContent).toContain('older than 7 days is forgotten now')
    expect(screen.getByTestId('confirm-consequence').textContent).toContain('cannot be undone')
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(puts).toEqual([])
    await fireEvent.click(save())
    await fireEvent.click(screen.getByTestId('confirm-button'))
    await vi.waitFor(() => expect(puts).toEqual([{ keepDays: 7 }]))
  })

  it('refuses what the server refuses, in its words, before sending', async () => {
    const puts = serve()
    render(HistoryPanel, { projectId: 'p' })
    await vi.waitFor(() => expect(days().value).toBe('30'))
    for (const value of ['0', '3651', 'ten', '2.5']) {
      await fireEvent.input(days(), { target: { value } })
      expect(screen.getByTestId('retention-invalid').textContent).toBe(
        'Keep history for 1 to 3650 days, or keep everything.',
      )
      expect(save().disabled).toBe(true)
    }
    expect(puts).toEqual([])
  })

  it('says when this server keeps no history (no database)', async () => {
    serve({ status: 404, body: { error: { code: 'not_found', message: 'no history' } } })
    render(HistoryPanel, { projectId: 'p' })
    expect((await screen.findByTestId('retention-none')).textContent).toContain('keeps no history')
  })
})
