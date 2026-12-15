import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import KitHarness from './KitHarness.svelte'

describe('Dialog (WP B1.1: traps focus, closes on Escape)', () => {
  it('moves focus in, keeps Tab inside, closes on Escape and returns focus to the opener', async () => {
    render(KitHarness)
    const opener = screen.getByTestId('opener')
    opener.focus()
    await fireEvent.click(opener)
    const dialog = screen.getByRole('dialog', { name: 'Add a project' })
    expect(dialog.getAttribute('aria-describedby')).toBeTruthy()
    const first = screen.getByTestId('first')
    const last = screen.getByTestId('last')
    expect(document.activeElement).toBe(first)

    last.focus()
    await fireEvent.keyDown(last, { key: 'Tab' })
    expect(dialog.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }))

    await fireEvent.keyDown(document.activeElement as Element, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)

    await fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(screen.getByTestId('state').textContent).toBe('closed')
    expect(document.activeElement).toBe(opener)
  })

  it('closes from its close button', async () => {
    render(KitHarness)
    await fireEvent.click(screen.getByTestId('opener'))
    await fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.getByTestId('state').textContent).toBe('closed')
  })
})

describe('ConfirmDialog', () => {
  it('states the consequence and, when dangerous, starts on Cancel', async () => {
    const onconfirm = vi.fn()
    const oncancel = vi.fn()
    render(KitHarness, { props: { kind: 'confirm', danger: true, onconfirm, oncancel } })
    await fireEvent.click(screen.getByTestId('opener'))
    expect(screen.getByTestId('confirm-consequence').textContent).toContain('This stops 2 running agents now')
    expect(document.activeElement?.textContent).toContain('Cancel')
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(oncancel).toHaveBeenCalledOnce()
    expect(onconfirm).not.toHaveBeenCalled()
  })

  it('confirming runs the action and is not reported as a cancel', async () => {
    const onconfirm = vi.fn()
    const oncancel = vi.fn()
    render(KitHarness, { props: { kind: 'confirm', onconfirm, oncancel } })
    await fireEvent.click(screen.getByTestId('opener'))
    expect(document.activeElement).toBe(screen.getByTestId('confirm-button'))
    await fireEvent.click(screen.getByTestId('confirm-button'))
    expect(onconfirm).toHaveBeenCalledOnce()
    expect(oncancel).not.toHaveBeenCalled()
    expect(screen.getByTestId('state').textContent).toBe('closed')
  })
})
