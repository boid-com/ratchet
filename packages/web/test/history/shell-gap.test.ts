import { render, screen } from '@testing-library/svelte'
import { createRawSnippet } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Section } from '../../src/router.ts'
import Shell from '../../src/shell/Shell.svelte'

// Today, for the words of the moment: the moment shown (01:45) is earlier the same day.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-11-19T02:30:00Z') })
})
afterEach(() => {
  vi.useRealTimers()
})

const body = createRawSnippet(() => ({ render: () => '<p>view</p>' }))

const PROJECT = { id: 'x', name: 'demo', mode: 'operate', run: null, questionsForYou: 0, commandsWaiting: 0 } as const

function shell(
  gap: { lastSeen: number; resumed: number } | null,
  project: typeof PROJECT | null = null,
  section: Section = 'now',
) {
  return render(Shell, {
    props: {
      project,
      link: { state: 'live', staleSince: null },
      section,
      at: '2026-11-19T01:45:00Z',
      gap,
      returnHref: '/p/x/now',
      children: body,
    },
  })
}

describe('a moment where the server was not running (lane R pass 3, item 5)', () => {
  it('the history banner says there is no record between two moments', () => {
    shell({ lastSeen: Date.parse('2026-11-19T01:30:00Z'), resumed: Date.parse('2026-11-19T02:00:00Z') })
    const note = screen.getByTestId('history-gap-note')
    expect(note.textContent).toContain('This server was not running then: no record between')
    expect(note.textContent).toContain('the page shows the last state it saw')
  })

  it('a moment the server watched says nothing more', () => {
    shell(null)
    expect(screen.queryByTestId('history-gap-note')).toBeNull()
    const banner = screen.getByTestId('history-banner')
    expect(banner.textContent).toContain('Showing the project as it was at')
    // The words of the rest of the interface; the exact time and zone on hover.
    expect(banner.textContent).not.toContain('GMT')
    expect(banner.querySelector('time')?.getAttribute('title')).toMatch(/2026/)
  })
})

describe('the moment can be changed while in the past (lane R pass 3, item 12)', () => {
  it('the history banner links to the Look back control, keeping the moment', () => {
    shell(null, PROJECT, 'now')
    const link = screen.getByTestId('history-change-moment')
    expect(link.textContent).toBe('Change the moment')
    expect(link.getAttribute('href')).toBe(`/p/x/activity?at=${encodeURIComponent('2026-11-19T01:45:00Z')}`)
  })

  it('on Activity, where the control is, the banner does not link to itself', () => {
    shell(null, PROJECT, 'activity')
    expect(screen.queryByTestId('history-change-moment')).toBeNull()
  })
})
