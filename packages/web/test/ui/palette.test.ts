import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import CommandPalette from '../../src/lib/ui/CommandPalette.svelte'
import { matchScore, type PaletteItem, rankItems } from '../../src/lib/ui/palette.ts'

const ITEMS: PaletteItem[] = [
  { id: 'a', group: 'Actions', label: 'Switch to the light theme', keywords: 'theme' },
  { id: 's1', group: 'Screens', label: 'Now', detail: 'platformer', href: '/p/x/now', keys: ['g', 'n'] },
  { id: 's2', group: 'Screens', label: 'Work', detail: 'platformer', href: '/p/x/work' },
  {
    id: 'p1',
    group: 'Projects',
    label: 'sample-workspace',
    detail: '/home/x/platformer',
    keywords: 'platformer-c5',
  },
  {
    id: 't1',
    group: 'Tasks',
    label: 'Jump physics',
    detail: 'T0022 · being worked on',
    keywords: 'T0022',
    href: '/p/x/tasks/T0022',
  },
  {
    id: 't2',
    group: 'Tasks',
    label: 'Wall jump',
    detail: 'T0023 · waiting to start',
    keywords: 'T0023',
    href: '/p/x/tasks/T0023',
  },
  ...Array.from({ length: 20 }, (_, i): PaletteItem => ({ id: `t${i + 10}`, group: 'Tasks', label: `Task ${i}` })),
]

describe('command palette ranking (UX §8)', () => {
  it('prefers a label that starts with the query, then a word of it, then any part, then the details', () => {
    const item = ITEMS[4] as PaletteItem
    expect(matchScore(item, 'jump')).toBe(0)
    expect(matchScore(item, 'phys')).toBe(1)
    expect(matchScore(item, 'T0022')).toBe(1)
    expect(matchScore(item, 'ysics')).toBe(2)
    expect(matchScore(item, 'worked')).toBe(3)
    expect(matchScore(item, 'jump wall')).toBeNull()
  })

  it('every word must match; results come best first, then by group', () => {
    expect(rankItems(ITEMS, 'jump').map((i) => i.id)).toEqual(['t1', 't2'])
    expect(rankItems(ITEMS, 'wall jump').map((i) => i.id)).toEqual(['t2'])
    expect(rankItems(ITEMS, 't0023').map((i) => i.id)).toEqual(['t2'])
  })

  it('with nothing typed, shows the first few of each group in group order', () => {
    const idle = rankItems(ITEMS, '')
    expect(idle[0]?.group).toBe('Screens')
    expect(idle.at(-1)?.group).toBe('Actions')
    expect(idle.filter((i) => i.group === 'Tasks')).toHaveLength(8)
    expect(idle.map((i) => i.group)).toEqual([...idle.map((i) => i.group)].sort((a, b) => order(a) - order(b)))
  })
})

const order = (group: string) => ['Screens', 'Projects', 'Tasks', 'Runs', 'Actions'].indexOf(group)

describe('CommandPalette (UX-3: every action reachable by keyboard)', () => {
  it('filters as you type, moves with the arrows, opens with Enter', async () => {
    const onchoose = vi.fn()
    render(CommandPalette, { props: { open: true, items: ITEMS, onchoose } })
    const input = await screen.findByTestId('command-palette-input')
    await fireEvent.input(input, { target: { value: 'jump' } })
    const options = screen.getAllByRole('option')
    expect(options.map((o) => o.textContent?.trim())).toEqual([
      expect.stringContaining('Jump physics'),
      expect.stringContaining('Wall jump'),
    ])
    expect(options[0]?.getAttribute('aria-selected')).toBe('true')
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0]?.id)
    await fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(screen.getAllByRole('option')[1]?.getAttribute('aria-selected')).toBe('true')
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1]?.id)
    await fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(screen.getAllByRole('option')[0]?.getAttribute('aria-selected')).toBe('true')
    await fireEvent.keyDown(input, { key: 'ArrowUp' })
    await fireEvent.keyDown(input, { key: 'Enter' })
    expect(onchoose).toHaveBeenCalledWith(ITEMS[5])
    expect(screen.queryByTestId('command-palette-input')).toBeNull()
  })

  it('says when nothing matches, and Escape closes without choosing', async () => {
    const onchoose = vi.fn()
    render(CommandPalette, { props: { open: true, items: ITEMS, onchoose } })
    const input = await screen.findByTestId('command-palette-input')
    await fireEvent.input(input, { target: { value: 'zzz' } })
    expect(screen.queryAllByRole('option')).toHaveLength(0)
    expect(screen.getByText('Nothing matches “zzz”.')).toBeTruthy()
    await fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByTestId('command-palette-input')).toBeNull()
    expect(onchoose).not.toHaveBeenCalled()
  })

  it('names each option with its group for a screen reader', async () => {
    render(CommandPalette, { props: { open: true, items: ITEMS, onchoose: () => {} } })
    const input = await screen.findByTestId('command-palette-input')
    await fireEvent.input(input, { target: { value: 'T0022' } })
    expect(screen.getByRole('option', { name: /^Tasks: Jump physics/ })).toBeTruthy()
  })
})
