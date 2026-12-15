import { fireEvent, render, screen } from '@testing-library/svelte'
import { createRawSnippet, flushSync } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import Badge from '../../src/lib/ui/Badge.svelte'
import Banner from '../../src/lib/ui/Banner.svelte'
import Button from '../../src/lib/ui/Button.svelte'
import EmptyState from '../../src/lib/ui/EmptyState.svelte'
import ErrorState from '../../src/lib/ui/ErrorState.svelte'
import Kbd from '../../src/lib/ui/Kbd.svelte'
import Meter from '../../src/lib/ui/Meter.svelte'
import Panel from '../../src/lib/ui/Panel.svelte'
import Skeleton from '../../src/lib/ui/Skeleton.svelte'
import StatePill from '../../src/lib/ui/StatePill.svelte'

const text = (value: string) => createRawSnippet(() => ({ render: () => `<span>${value}</span>` }))

describe('Button', () => {
  it('runs its action on click', async () => {
    const onclick = vi.fn()
    render(Button, { props: { onclick, children: text('Answer and retry') } })
    await fireEvent.click(screen.getByRole('button', { name: 'Answer and retry' }))
    expect(onclick).toHaveBeenCalledOnce()
  })

  it('while busy shows progress and refuses clicks', async () => {
    const onclick = vi.fn()
    render(Button, { props: { onclick, busy: true, children: text('Sending') } })
    const button = screen.getByRole('button', { name: 'Sending' })
    expect(button.getAttribute('aria-busy')).toBe('true')
    expect((button as HTMLButtonElement).disabled).toBe(true)
    await fireEvent.click(button)
    expect(onclick).not.toHaveBeenCalled()
  })

  it('renders a link when given an href, and a disabled button when disabled', () => {
    render(Button, { props: { href: '/p/x/now', children: text('Open Now') } })
    expect(screen.getByRole('link', { name: 'Open Now' }).getAttribute('href')).toBe('/p/x/now')
    render(Button, { props: { href: '/p/x/now', disabled: true, children: text('Not now') } })
    expect((screen.getByRole('button', { name: 'Not now' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('carries its variant as a class for the styles', () => {
    render(Button, { props: { variant: 'danger', children: text('Stop the run') } })
    expect(screen.getByRole('button').classList.contains('danger')).toBe(true)
  })
})

describe('StatePill', () => {
  it('always shows the state in words beside the colour (UX-4)', () => {
    render(StatePill, { props: { tone: 'run', label: 'Working', detail: '2 agents', pulse: true, testid: 'pill' } })
    const pill = screen.getByTestId('pill')
    expect(pill.textContent?.replace(/\s+/g, ' ').trim()).toBe('Working · 2 agents')
    expect(pill.dataset.tone).toBe('run')
  })
  it('is a link when it has somewhere to go', () => {
    render(StatePill, { props: { tone: 'mute', label: 'Idle', href: '/p/x/now' } })
    expect(screen.getByRole('link').getAttribute('href')).toBe('/p/x/now')
  })
})

describe('Badge', () => {
  it('names a bare number for assistive technology', () => {
    render(Badge, { props: { tone: 'warn', label: '2 questions for you', children: text('2') } })
    expect(screen.getByLabelText('2 questions for you').textContent).toBe('2')
  })
})

describe('Panel', () => {
  it('has a heading that names its region', () => {
    render(Panel, { props: { title: 'Right now', children: text('lanes') } })
    expect(screen.getByRole('region', { name: 'Right now' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Right now' })).toBeTruthy()
  })

  it('collapses and expands, saying so to assistive technology', async () => {
    render(Panel, {
      props: { title: 'Technical issues', count: 4, collapsible: true, collapsed: true, children: text('cards') },
    })
    const toggle = screen.getByRole('button', { name: /Technical issues/ })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('cards')).toBeNull()
    expect(toggle.textContent).toContain('4')
    await fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('cards')).toBeTruthy()
  })
})

describe('Meter', () => {
  it.each([
    [10, 60, 'run'],
    [48, 60, 'warn'],
    [60, 60, 'bad'],
    [90, 60, 'bad'],
  ])('%i of %i is %s', (value, max, tone) => {
    render(Meter, { props: { value, max, label: 'Elapsed of the time limit', testid: 'm' } })
    expect(screen.getByTestId('m').dataset.tone).toBe(tone)
  })

  it('exposes its value and words', () => {
    render(Meter, { props: { value: 14, max: 60, label: 'Elapsed', text: '14 min of 60 min' } })
    const meter = screen.getByRole('meter', { name: 'Elapsed' })
    expect(meter.getAttribute('aria-valuenow')).toBe('14')
    expect(meter.getAttribute('aria-valuetext')).toBe('14 min of 60 min')
    expect(screen.getByText('14 min of 60 min')).toBeTruthy()
  })
})

describe('states every view handles (UX §7)', () => {
  it('EmptyState says what is empty and why', () => {
    render(EmptyState, { props: { title: 'Nothing needs you', children: text('Questions appear here.') } })
    expect(screen.getByText('Nothing needs you')).toBeTruthy()
    expect(screen.getByText('Questions appear here.')).toBeTruthy()
  })

  it('ErrorState says what failed and offers a retry', async () => {
    const onretry = vi.fn()
    render(ErrorState, { props: { title: 'The project could not be read', message: 'ENOENT', onretry } })
    expect(screen.getByRole('alert').textContent).toContain('The project could not be read')
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(onretry).toHaveBeenCalledOnce()
  })

  it('ErrorState has no retry when there is nothing to retry', () => {
    render(ErrorState, { props: { title: 'Gone' } })
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('Skeleton is a busy status with the requested number of lines', () => {
    render(Skeleton, { props: { lines: 4, label: 'Loading tasks' } })
    const status = screen.getByRole('status', { name: 'Loading tasks' })
    expect(status.getAttribute('aria-busy')).toBe('true')
    expect(status.children).toHaveLength(4)
  })

  it('Banner is announced as a status', () => {
    render(Banner, { props: { tone: 'warn', children: text('Reconnecting…') } })
    expect(screen.getByRole('status').textContent).toContain('Reconnecting…')
  })

  it('Kbd shows each key', () => {
    render(Kbd, { props: { keys: ['Ctrl', 'K'] } })
    expect([...document.querySelectorAll('kbd')].map((k) => k.textContent)).toEqual(['Ctrl', 'K'])
    flushSync()
  })
})
