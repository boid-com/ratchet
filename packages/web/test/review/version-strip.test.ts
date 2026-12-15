import type { IntegrationEntry, TaskNode } from '@ratchet-ui/shared'
import { fireEvent, render, screen } from '@testing-library/svelte'
import { afterEach, describe, expect, it } from 'vitest'
import { nav } from '../../src/lib/nav/location.svelte.ts'
import VersionStrip from '../../src/routes/review/VersionStrip.svelte'

/**
 * F-FU1 criterion 5: on the strip a version with something to look at differs from one without in more than
 * a number, and not by colour alone; the line above counts them; "only those" filters, and the choice is
 * kept in the address, so the same view comes back from it.
 */
const c = (n: number) => n.toString(16).padStart(40, '0')
const entry = (n: number, previews: number) =>
  ({
    seq: n,
    at: `2026-11-17T${String(10 + n).padStart(2, '0')}:00:00.000Z`,
    kind: 'accept',
    from: c(n - 1),
    to: c(n),
    taskId: `T${n}`,
    attempt: 1,
    title: `Version ${n}`,
    replayed: false,
    main: null,
    batch: null,
    reverted: [],
    culprit: null,
    takenOut: null,
    suite: { state: 'passed', on: c(n), batch: 1, at: null, failedBefore: null, byTry: false, since: null },
    fix: null,
    outside: null,
    changed: null,
    previews,
  }) satisfies IntegrationEntry

const entries = [entry(1, 0), entry(2, 7), entry(3, 0), entry(4, 0), entry(5, 2), entry(6, 0)]
const props = (selected: number) => ({
  entries,
  tasks: new Map<string, TaskNode>(),
  selected,
  compared: -1,
  href: (index: number) => `/p/demo/review/${entries[index]?.to}${nav.search}`,
  go: () => {},
})
const marks = () => screen.getAllByTestId('timeline-entry')

afterEach(() => {
  nav.navigate('/', { replace: true })
})

describe('the version strip', () => {
  it('sets versions with something to look at apart by frame, an eye with a count and words, not by colour alone', () => {
    nav.navigate('/p/demo/review', { replace: true })
    render(VersionStrip, { props: props(1) })
    const [empty, full] = [marks()[0] as HTMLElement, marks()[1] as HTMLElement]

    expect(full.dataset.has).toBe('yes')
    expect(full.classList.contains('has')).toBe(true)
    expect(full.querySelector('[data-testid="timeline-looks"] svg')).not.toBeNull()
    expect(full.querySelector('[data-testid="timeline-looks"]')?.textContent).toBe('7')
    expect(full.textContent).toContain('7 things to look at')

    expect(empty.dataset.has).toBe('no')
    expect(empty.classList.contains('has')).toBe(false)
    expect(empty.querySelector('[data-testid="timeline-looks"]')).toBeNull()
    expect(empty.textContent).toContain('nothing to look at')
    expect(empty.title).toContain('nothing to look at')
  })

  it('says how many versions have something to look at', () => {
    nav.navigate('/p/demo/review', { replace: true })
    render(VersionStrip, { props: props(1) })
    expect(screen.getByTestId('review-looks-count').textContent).toBe('2 of 6 versions have something to look at')
    expect(marks()).toHaveLength(6)
  })

  it('shows only those when asked, keeps the choice in the address, and comes back the same from it', async () => {
    nav.navigate('/p/demo/review/abc?at=2026-11-18T00:00:00Z', { replace: true })
    const first = render(VersionStrip, { props: props(1) })
    await fireEvent.click(screen.getByTestId('review-only'))
    expect(nav.query.get('only')).toBe('previews')
    // The rest of the address stays: the version and the moment.
    expect(nav.pathname).toBe('/p/demo/review/abc')
    expect(nav.query.get('at')).toBe('2026-11-18T00:00:00Z')
    expect(marks().map((m) => m.dataset.index)).toEqual(['1', '4'])
    // The scrubber steps through those only.
    expect((screen.getByTestId('timeline-scrubber') as HTMLInputElement).max).toBe('1')

    // A reload, or a link: the page is made again from the address alone.
    first.unmount()
    render(VersionStrip, { props: props(1) })
    expect((screen.getByTestId('review-only') as HTMLInputElement).checked).toBe(true)
    expect(marks().map((m) => m.dataset.index)).toEqual(['1', '4'])

    await fireEvent.click(screen.getByTestId('review-only'))
    expect(nav.query.get('only')).toBeNull()
    expect(marks()).toHaveLength(6)
  })

  it('showing only those, keeps the version being looked at on the strip even when it has nothing', () => {
    nav.navigate('/p/demo/review?only=previews', { replace: true })
    render(VersionStrip, { props: props(3) })
    expect(marks().map((m) => m.dataset.index)).toEqual(['1', '3', '4'])
    expect(marks()[1]?.getAttribute('aria-current')).toBe('page')
  })

  it('says so plainly when no version has anything, and offers no filter', () => {
    nav.navigate('/p/demo/review', { replace: true })
    const none = entries.map((e) => ({ ...e, previews: 0 }))
    render(VersionStrip, { props: { ...props(5), entries: none } })
    expect(screen.getByTestId('review-looks').textContent?.trim()).toBe(
      'None of the 6 versions have anything to look at yet.',
    )
    expect(screen.queryByTestId('review-only')).toBeNull()
  })
})
