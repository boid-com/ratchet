import { render, screen } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import VirtualHarness from './VirtualHarness.svelte'

describe('VirtualList', () => {
  it('is a named list that does not put every row of a long list in the page', () => {
    render(VirtualHarness, { props: { count: 10_000 } })
    const list = screen.getByRole('list', { name: 'Events' })
    const rendered = list.querySelectorAll('[role="listitem"]').length
    expect(rendered).toBeLessThan(200)
  })
})
