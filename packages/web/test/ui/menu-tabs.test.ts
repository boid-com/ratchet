import { fireEvent, render, screen } from '@testing-library/svelte'
import { createRawSnippet, flushSync } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import Menu from '../../src/lib/ui/Menu.svelte'
import Tabs from '../../src/lib/ui/Tabs.svelte'

describe('Menu (WP B1.1: arrow-navigable)', () => {
  const items = () => [
    { id: 'pause', label: 'Pause', onselect: vi.fn() },
    { id: 'resume', label: 'Resume', disabled: true },
    { id: 'stop', label: 'Stop the run', danger: true, onselect: vi.fn() },
    { id: 'settings', label: 'Settings', href: '/p/x/settings' },
  ]

  it('opens from the keyboard on the first item and moves with arrows, skipping disabled ones', async () => {
    const list = items()
    render(Menu, { props: { label: 'Run controls', items: list } })
    const trigger = screen.getByRole('button', { name: /Run controls/ })
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
    await fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    await vi.waitFor(() => expect(document.activeElement?.textContent).toContain('Pause'))
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    const menu = screen.getByRole('menu')
    await fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement?.textContent).toContain('Stop the run')
    await fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement?.textContent).toContain('Settings')
    await fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement?.textContent).toContain('Pause')
    await fireEvent.keyDown(menu, { key: 'End' })
    expect(document.activeElement?.textContent).toContain('Settings')
    await fireEvent.keyDown(menu, { key: 's' })
    expect(document.activeElement?.textContent).toContain('Stop the run')
    await fireEvent.click(document.activeElement as Element)
    expect(list[2]?.onselect).toHaveBeenCalledOnce()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('opens on the last item with Arrow Up and closes on Escape', async () => {
    render(Menu, { props: { label: 'Run controls', items: items() } })
    const trigger = screen.getByRole('button', { name: /Run controls/ })
    await fireEvent.keyDown(trigger, { key: 'ArrowUp' })
    await vi.waitFor(() => expect(document.activeElement?.textContent).toContain('Settings'))
    await fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('a disabled item does nothing and a press outside closes the menu', async () => {
    const list = items()
    render(Menu, { props: { label: 'Run controls', items: list } })
    await fireEvent.click(screen.getByRole('button', { name: /Run controls/ }))
    const resume = screen.getByRole('menuitem', { name: 'Resume' })
    expect(resume.getAttribute('aria-disabled')).toBe('true')
    await fireEvent.click(resume)
    expect(screen.getByRole('menu')).toBeTruthy()
    await fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
  })
})

describe('Tabs', () => {
  const panel = createRawSnippet((id: () => string) => ({ render: () => `<p>panel ${id()}</p>` }))
  const tabs = [
    { id: 'you', label: 'For you', count: 1 },
    { id: 'tech', label: 'Technical issues', count: 4 },
    { id: 'all', label: 'All' },
  ]

  it('marks the selected tab, keeps one tab in the tab order, and links the panel', () => {
    render(Tabs, { props: { tabs, selected: 'you', label: 'Questions', panel } })
    const you = screen.getByRole('tab', { name: /For you/ })
    expect(you.getAttribute('aria-selected')).toBe('true')
    expect(you.tabIndex).toBe(0)
    expect(screen.getByRole('tab', { name: /Technical/ }).tabIndex).toBe(-1)
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(you.id)
    expect(screen.getByRole('tabpanel').textContent).toContain('panel you')
  })

  it('moves and selects with arrows, Home and End, wrapping around', async () => {
    const onchange = vi.fn()
    render(Tabs, { props: { tabs, selected: 'you', label: 'Questions', panel, onchange } })
    const list = screen.getByRole('tablist')
    const current = () => screen.getAllByRole('tab').find((t) => t.getAttribute('aria-selected') === 'true')
    await fireEvent.keyDown(list, { key: 'ArrowRight' })
    flushSync()
    expect(current()?.textContent).toContain('Technical issues')
    expect(document.activeElement).toBe(current())
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(current()?.id)
    await fireEvent.keyDown(list, { key: 'End' })
    expect(current()?.textContent).toContain('All')
    await fireEvent.keyDown(list, { key: 'ArrowRight' })
    expect(current()?.textContent).toContain('For you')
    await fireEvent.keyDown(list, { key: 'ArrowLeft' })
    expect(current()?.textContent).toContain('All')
    await fireEvent.keyDown(list, { key: 'Home' })
    expect(current()?.textContent).toContain('For you')
    expect(onchange.mock.calls.map((c) => c[0])).toEqual(['tech', 'all', 'you', 'all', 'you'])
  })
})
