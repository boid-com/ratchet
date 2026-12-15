import { render, screen } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Clock, clock } from '../../src/lib/format/clock.svelte.ts'
import type { ActionsState } from '../../src/lib/live/actions.svelte.ts'
import SupervisorPanel from '../../src/routes/now/SupervisorPanel.svelte'
import { iso, supervisor, T0 } from '../fixtures/project-view.ts'

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: T0 }))
afterEach(() => {
  clock.freezeAt(null)
  vi.useRealTimers()
})

describe('the page clock in history mode (lane R, history pass 3 item 2)', () => {
  it('reads the pinned moment while pinned, and the present again after', () => {
    const c = new Clock()
    expect(c.now).toBe(T0)
    c.freezeAt(T0 - 86_400_000)
    expect(c.now).toBe(T0 - 86_400_000)
    expect(c.present).toBe(T0)
    c.freezeAt(null)
    expect(c.now).toBe(T0)
  })

  it('measures a heartbeat from the moment shown, not from today', () => {
    const noActions: ActionsState = { catalogue: {}, problem: null, available: () => null }
    const lock = {
      pid: 7,
      mode: 'tick',
      since: iso(-86_400_000 - 60_000),
      heartbeatAt: iso(-86_400_000 - 20_000),
      stale: false,
    }
    clock.freezeAt(T0 - 86_400_000)
    render(SupervisorPanel, {
      props: { projectId: 'p', supervisor: supervisor({ lock } as never), activities: [], actions: noActions },
    })
    const text = screen.getByTestId('supervisor-lock').textContent ?? ''
    expect(text).toContain('heartbeat 20 s ago')
    expect(text).not.toContain('24 h')
  })
})
