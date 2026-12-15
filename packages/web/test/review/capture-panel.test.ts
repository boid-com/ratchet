import { fireEvent, render, screen, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import CaptureRecipePanel from '../../src/routes/review/CaptureRecipePanel.svelte'

/**
 * The capture recipe's draft survives the Review page being re-created (pinning a version in the address
 * does that): the E8 e2e lost its typed recipe this way under load (flaky issue, 04:28).
 */
beforeEach(() => {
  const status = { recipe: null, runs: [], tools: { screenshot: '/tools/capture/screenshot.mjs' } }
  vi.stubGlobal(
    'fetch',
    async () => new Response(JSON.stringify(status), { status: 200, headers: { 'content-type': 'application/json' } }),
  )
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the capture recipe panel', () => {
  it('keeps what was typed, and stays open, when the page is re-created', async () => {
    const first = render(CaptureRecipePanel, { props: { project: 'kept', operate: true } })
    await fireEvent.click(screen.getByRole('button', { name: /Capture recipe/ }))
    const typed = 'node build.mjs && node "$RATCHET_UI_SCREENSHOT" dist "$CAPTURE_OUT/home.png"'
    await fireEvent.input(screen.getByTestId('capture-command'), { target: { value: typed } })
    first.unmount()

    render(CaptureRecipePanel, { props: { project: 'kept', operate: true } })
    await waitFor(() => expect((screen.getByTestId('capture-command') as HTMLTextAreaElement).value).toBe(typed))
    expect(screen.getByTestId('capture-save')).toBeTruthy()
  })

  it('another project starts with its own empty draft', () => {
    render(CaptureRecipePanel, { props: { project: 'other', operate: true } })
    expect(screen.queryByTestId('capture-command')).toBeNull()
  })
})
