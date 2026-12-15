import { type Alert, internalTermsIn, type Supervisor } from '@ratchet-ui/shared'
import { render, screen } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionsState } from '../../src/lib/live/actions.svelte.ts'
import { notifier } from '../../src/lib/live/notifications.svelte.ts'
import AlertsStrip from '../../src/routes/now/AlertsStrip.svelte'
import HealthPanel from '../../src/routes/now/HealthPanel.svelte'
import NotGoingWell from '../../src/routes/now/NotGoingWell.svelte'
import { releaseName } from '../../src/routes/now/now-model.ts'
import Progress from '../../src/routes/now/Progress.svelte'
import SupervisorPanel from '../../src/routes/now/SupervisorPanel.svelte'
import { health, iso, supervisor, T0, task } from '../fixtures/project-view.ts'

/** Words a careful reader would object to on a fresh, running sandbox (lane B's look at Now, 03:00). */
const noActions: ActionsState = { catalogue: {}, problem: null, available: () => null }

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: T0 }))
afterEach(() => vi.useRealTimers())

describe('NOW-6: the schedule is stated only as far as it was read (lane R audit, r-schedule-said-running…)', () => {
  const words = (schedule: Supervisor['schedule']) => {
    render(SupervisorPanel, {
      props: { projectId: 'p', supervisor: supervisor({ schedule }), activities: [], actions: noActions },
    })
    return screen.getByTestId('supervisor-schedule').textContent?.replace(/\s+/g, ' ').trim()
  }
  const unit = 'ratchet-tick-demo-1234abcd.timer'

  it('a timer whose state was not read is not called running', () => {
    expect(words({ unit, active: null, lastRunAt: null, nextRunAt: null })).toBe(
      'a timer is installed · whether it is running now is not checked here',
    )
  })
  it('a timer read as running says so', () => {
    expect(words({ unit, active: true, lastRunAt: null, nextRunAt: null })).toBe('running')
  })
  it('a timer read as stopped says so, with its unit', () => {
    expect(words({ unit, active: false, lastRunAt: null, nextRunAt: null })).toBe(`not running · ${unit}`)
  })
  it('no timer at all', () => {
    expect(words(null)).toBe('none known for this project')
  })
})

describe('Now panels in plain words', () => {
  it('a fresh heartbeat reads "just now", not "0 s ago"', () => {
    const lock = { pid: 4242, mode: 'tick', since: iso(-3000), heartbeatAt: iso(-2000), stale: false, host: null }
    render(SupervisorPanel, {
      props: {
        projectId: 'p',
        supervisor: supervisor({ lock } as never),
        activities: [],
        actions: noActions,
      },
    })
    const text = screen.getByTestId('supervisor-lock').textContent ?? ''
    expect(text).toContain('heartbeat just now')
    expect(text).not.toMatch(/0 s ago/)
    // No release recorded: said in words, with the way to the versions, not "version unknown".
    const release = screen.getByTestId('supervisor-release')
    expect(release.textContent).toContain('not recorded by the cycle')
    expect(release.querySelector('a')?.getAttribute('href')).toBe('/p/p/settings')
  })

  it('the schedule says whether its timer is enabled, as read from its files (r-schedule-said-running)', () => {
    const shown = (schedule: Record<string, unknown> | null) => {
      const { unmount } = render(SupervisorPanel, {
        props: { projectId: 'p', supervisor: supervisor({ schedule } as never), activities: [], actions: noActions },
      })
      const text = screen.getByTestId('supervisor-schedule').textContent?.replace(/\s+/g, ' ').trim() ?? ''
      unmount()
      return text
    }
    const unit = { unit: 'ratchet-tick-p.service', lastRunAt: null, nextRunAt: null }
    expect(shown({ ...unit, active: null, enabled: true })).toBe(
      'a timer is installed and enabled · whether it is running now is not checked here',
    )
    expect(shown({ ...unit, active: null, enabled: false })).toBe(
      'a timer is installed, not enabled · whether it is running now is not checked here',
    )
    expect(shown({ ...unit, active: null })).toBe(
      'a timer is installed · whether it is running now is not checked here',
    )
    expect(shown({ ...unit, active: false, enabled: true })).toContain('not running')
    expect(shown(null)).toBe('none known for this project')
  })

  it('no tries yet says so, and a zero hourly rate is left out', () => {
    const empty = { ...health().last24h, attempts: 0, accepted: 0, acceptRate: null }
    render(HealthPanel, {
      props: {
        health: health({
          last24h: empty,
          frontierToday: { ...health().frontierToday, calls: 0, usd: 0, maxCalls: 40, maxUsd: 20, usdPerHour: 0 },
        }),
      },
    })
    expect(screen.getByTestId('health-accept').textContent?.trim()).toBe('no tries yet')
    expect(screen.getByTestId('health-busy').textContent?.replace(/\s+/g, ' ').trim()).toBe('52 % of the time')
    expect(document.body.textContent).not.toContain('$0 an hour')
    expect(document.body.textContent).toContain('0 of 40 calls')
  })

  it('a project whose workers are all cloud models says the local busy time is not measured, not 0 %', () => {
    render(HealthPanel, { props: { health: health({ last24h: { ...health().last24h, localBusyShare: null } }) } })
    expect(screen.getByTestId('health-busy').textContent?.trim()).toBe('not measured: no local worker')
  })

  it('an alert says what happens next, so the owner need not ask whether Ratchet is handling it (live run: suite failing)', () => {
    const alert = (kind: Alert['kind'], minutes: number, detail: string | null = null): Alert => ({
      id: `${kind}:1`,
      kind,
      lane: 'you',
      since: iso(-minutes * 60_000),
      taskId: null,
      questionId: null,
      detail,
    })
    const kinds = ['suite-failing', 'stopped', 'held', 'work-taken-back', 'idle-with-work', 'budget-high'] as const
    render(AlertsStrip, {
      props: { alerts: kinds.map((kind, i) => alert(kind, 50 - i, kind === 'stopped' ? 'by hand' : null)) },
    })
    expect(screen.getByTestId('alert-suite-failing').textContent).toContain(
      'Ratchet finds the change that broke it and takes it back out by itself',
    )
    expect(screen.getByTestId('alert-stopped').textContent).toContain('Nothing runs until someone restarts the run')
    const lines = screen.getAllByTestId('alert-next')
    expect(lines).toHaveLength(6)
    for (const line of lines) expect(internalTermsIn(line.textContent ?? ''), line.textContent ?? '').toEqual([])
  })

  it('an alert about one task names it and leads to it (the unreadable-file alert, AUDIT r-lane-a-pass-3 item 2)', () => {
    notifier.setTechnical(true)
    try {
      const unreadable: Alert = {
        id: 'unreadable:1',
        kind: 'unreadable',
        lane: 'operator',
        since: iso(-60_000),
        taskId: 'T0022',
        questionId: null,
        detail: 'tasks/T0022.json: permission denied',
      }
      const held: Alert = { ...unreadable, id: 'held:1', kind: 'held', lane: 'you', taskId: null, detail: null }
      render(AlertsStrip, {
        props: {
          alerts: [unreadable, held],
          projectId: 'demo-1234',
          tasks: new Map([['T0022', { title: 'Wall jump' }]]),
        },
      })
      const link = screen.getByTestId('alert-task')
      expect(link.textContent?.trim()).toBe('Wall jump (T0022)')
      expect(link.getAttribute('href')).toBe('/p/demo-1234/tasks/T0022')
      expect(screen.getByTestId('alert-unreadable').contains(link)).toBe(true)
      // An alert about no one task links nowhere.
      expect(screen.getByTestId('alert-held').querySelector('a')).toBeNull()
    } finally {
      notifier.setTechnical(false)
    }
  })

  it('large call counts are written with thousands separated (demo sandbox: "30 of 100000 calls")', () => {
    render(HealthPanel, {
      props: {
        health: health({
          frontierToday: {
            ...health().frontierToday,
            calls: 30,
            usd: 15,
            maxCalls: 100_000,
            maxUsd: 100_000,
            usdPerHour: 0,
          },
        }),
      },
    })
    expect(screen.getByTestId('health-spend').textContent).toContain('30 of 100,000 calls')
  })

  it('Tries kept shows Ratchet’s rate and words its other numbers as what they are (lane R audit NOW-10, the real run’s numbers)', () => {
    const real = { ...health().last24h, attempts: 103, accepted: 40, acceptRate: 0.4158 }
    render(HealthPanel, { props: { health: health({ last24h: real }) } })
    const line = screen.getByTestId('health-accept').textContent?.replace(/\s+/g, ' ').trim()
    expect(line).toBe('42 % · 40 tasks finished in 103 tries')
    expect(line).not.toContain('40 of 103')
  })

  it('Tries kept says how many of its tries are still running, which the chart beside does not count (lane F, 06:24)', () => {
    const real = { ...health().last24h, attempts: 103, accepted: 40, acceptRate: 0.4158 }
    render(HealthPanel, {
      props: { health: health({ last24h: real }), running: [iso(-20 * 60_000), iso(-30 * 60 * 60_000)] },
    })
    // The try started 30 h ago is outside the last 24 hours, so not among its 103.
    expect(screen.getByTestId('health-accept').textContent?.replace(/\s+/g, ' ').trim()).toBe(
      '42 % · 40 tasks finished in 103 tries, 1 still running',
    )
  })

  it('Not going well says how many of a task’s tries were guided by the operator (GDN-5)', () => {
    render(NotGoingWell, {
      props: {
        projectId: 'p',
        tasks: [
          task({ id: 'T0074', tries: 4, guidedTries: 2, latestOutcome: 'verify-fail' }),
          task({ id: 'T0078', tries: 3, guidedTries: 0, latestOutcome: 'gate-fail' }),
        ],
      },
    })
    expect(screen.getByTestId('struggling-T0074').textContent).toContain('4 tries')
    expect(screen.getByTestId('struggling-T0074').textContent).toContain('2 guided by the operator')
    expect(screen.getByTestId('struggling-T0078').querySelector('[data-testid="struggling-guided"]')).toBeNull()
  })

  it('Progress names, per requirement, the task being built and the next one, as Ratchet’s report does (lane R, NOW-8)', () => {
    render(Progress, {
      props: {
        projectId: 'p',
        tasks: [
          task({ id: 'T1', requirements: ['R07'], status: 'accepted', accepted: { commit: 'abc', at: iso(-60_000) } }),
          task({
            id: 'T2',
            title: 'Ice greybox',
            requirements: ['R07'],
            status: 'running',
            running: { n: 1, startedAt: iso(-60_000) },
          }),
          task({ id: 'T3', title: 'Volcano greybox', requirements: ['R07'], status: 'ready' }),
          task({ id: 'T4', title: 'Lava pits', requirements: ['R07'], status: 'ready' }),
        ],
        order: [
          { taskId: 'T3', position: 1, waitsFor: null },
          { taskId: 'T4', position: 2, waitsFor: null },
        ],
      },
    })
    const row = screen.getByTestId('progress-R07')
    expect(row.querySelector('[data-testid="progress-building"]')?.textContent).toBe('Being built: Ice greybox')
    expect(row.querySelector('[data-testid="progress-next"]')?.textContent).toBe('Next: Volcano greybox and 1 more')
    expect(row.textContent).toContain('1 finished, 1 being built, 2 next')
  })

  it('a cycle that is still running reads "This cycle", not a last cycle an hour ago (owner walk, live run)', () => {
    render(SupervisorPanel, {
      props: {
        projectId: 'p',
        supervisor: supervisor({
          lastCycle: { tick: 571, startedAt: iso(-55 * 60_000), endedAt: null, ending: null },
          release: '/home/operator/apps/ratchet-releases/da327fb72a2adcbede8506535d95a68c99e79843/ratchet',
        }),
        activities: [],
        actions: noActions,
      },
    })
    const cycle = screen.getByTestId('supervisor-cycle').textContent?.replace(/\s+/g, ' ') ?? ''
    expect(cycle).toContain('running for 55 min')
    expect(cycle).toContain('cycle 571')
    expect(document.body.textContent).toContain('This cycle')
    expect(document.body.textContent).not.toContain('Last cycle')
    const release = screen.getByTestId('supervisor-release').querySelector('code')
    expect(release?.textContent).toBe('release da327fb')
    expect(release?.getAttribute('title')).toContain('/ratchet-releases/da327fb')
  })

  it('names a release by its commit, and keeps anything else as it is', () => {
    expect(releaseName('/x/ratchet-releases/da327fb72a2adcbede8506535d95a68c99e79843/ratchet')).toBe('release da327fb')
    expect(releaseName('da327fb')).toBe('release da327fb')
    expect(releaseName('0.1.0')).toBe('0.1.0')
  })

  it('finished work waiting to be looked at says how much, in plain words, with the way to Review', () => {
    render(SupervisorPanel, {
      props: {
        projectId: 'p',
        supervisor: supervisor({
          notices: [{ kind: 'review-queue', reason: '9 accepted tasks await review (limit 5)', since: iso(-60_000) }],
        }),
        activities: [],
        actions: noActions,
      },
    })
    const notice = screen.getByTestId('notice-review-queue')
    expect(notice.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      '9 finished tasks wait for you to look at them: Review.',
    )
    expect(notice.querySelector('a')?.getAttribute('href')).toBe('/p/p/review')
    expect(document.body.textContent).not.toContain('operator review')
  })
})
