import { fireEvent, render, screen } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import IconButton from '../../src/lib/ui/IconButton.svelte'

afterEach(() => vi.useRealTimers())

describe('Tooltip (through IconButton)', () => {
  it('is reachable by keyboard focus and linked to its trigger', async () => {
    render(IconButton, { props: { icon: 'refresh', label: 'Refresh the list' } })
    const button = screen.getByRole('button', { name: 'Refresh the list' })
    const tip = screen.getByRole('tooltip', { hidden: true })
    expect(button.getAttribute('aria-describedby')).toBe(tip.id)
    expect(tip.classList.contains('open')).toBe(false)
    await fireEvent.focusIn(button)
    expect(tip.classList.contains('open')).toBe(true)
    await fireEvent.keyDown(button, { key: 'Escape' })
    expect(tip.classList.contains('open')).toBe(false)
    await fireEvent.focusIn(button)
    await fireEvent.focusOut(button)
    expect(tip.classList.contains('open')).toBe(false)
  })

  it('appears on hover after a short delay', async () => {
    vi.useFakeTimers()
    render(IconButton, { props: { icon: 'refresh', label: 'Refresh' } })
    const host = screen.getByRole('button').parentElement as HTMLElement
    const tip = screen.getByRole('tooltip', { hidden: true })
    await fireEvent.mouseEnter(host)
    expect(tip.classList.contains('open')).toBe(false)
    vi.advanceTimersByTime(400)
    await Promise.resolve()
    const { flushSync } = await import('svelte')
    flushSync()
    expect(tip.classList.contains('open')).toBe(true)
    await fireEvent.mouseLeave(host)
    expect(tip.classList.contains('open')).toBe(false)
  })

  it('a toggle states whether it is on', () => {
    render(IconButton, { props: { icon: 'panel', label: 'Side panel', pressed: true, tooltip: false } })
    expect(screen.getByRole('button', { name: 'Side panel' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByRole('tooltip', { hidden: true })).toBeNull()
  })
})
