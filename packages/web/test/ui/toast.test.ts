import { fireEvent, render, screen } from '@testing-library/svelte'
import { flushSync } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Toaster from '../../src/lib/ui/Toaster.svelte'
import { toasts } from '../../src/lib/ui/toast.svelte.ts'

afterEach(() => {
  for (const item of toasts.items) toasts.dismiss(item.id)
  vi.useRealTimers()
})

describe('Toast', () => {
  it('shows a message in a polite live region and leaves by itself', () => {
    vi.useFakeTimers()
    render(Toaster)
    toasts.show('Answer queued for E0041')
    flushSync()
    expect(screen.getByRole('region', { name: 'Notifications' }).getAttribute('aria-live')).toBe('polite')
    expect(screen.getByRole('status').textContent).toContain('Answer queued for E0041')
    vi.advanceTimersByTime(5100)
    flushSync()
    expect(screen.queryByTestId('toast')).toBeNull()
  })

  it('keeps an error until dismissed and announces it as an alert', async () => {
    vi.useFakeTimers()
    render(Toaster)
    toasts.show('The command failed', { tone: 'bad' })
    flushSync()
    vi.advanceTimersByTime(60_000)
    flushSync()
    expect(screen.getByRole('alert').textContent).toContain('The command failed')
    await fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('runs its action once and goes', async () => {
    render(Toaster)
    const onclick = vi.fn()
    toasts.show('Answer sent', { action: { label: 'Undo', onclick } })
    flushSync()
    await fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(onclick).toHaveBeenCalledOnce()
    expect(screen.queryByTestId('toast')).toBeNull()
  })

  it('keeps at most four on screen', () => {
    render(Toaster)
    for (let i = 0; i < 6; i++) toasts.show(`message ${i}`, { timeout: 0 })
    flushSync()
    expect(screen.getAllByTestId('toast')).toHaveLength(4)
    expect(screen.getAllByTestId('toast')[3]?.textContent).toContain('message 5')
  })
})
