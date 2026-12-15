import { fireEvent, render, screen } from '@testing-library/svelte'
import { createRawSnippet, flushSync } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Match } from '../../src/router.ts'
import { detail } from '../../src/shell/detail.svelte.ts'
import type { ShellProject } from '../../src/shell/model.ts'
import RouteView from '../../src/shell/RouteView.svelte'
import Shell from '../../src/shell/Shell.svelte'
import { theme } from '../../src/shell/theme.svelte.ts'
import CountingView from '../fixtures/CountingView.svelte'

const body = createRawSnippet(() => ({ render: () => '<p>view</p>' }))

const project: ShellProject = {
  id: 'basket-demo',
  name: 'Basket',
  mode: 'observe',
  run: { tone: 'run', label: 'Working', detail: '2 agents', pulse: true },
  questionsForYou: 1,
  commandsWaiting: 2,
}

function shell(props: Partial<Parameters<typeof Shell>[1]> = {}) {
  return render(Shell, {
    props: {
      project,
      link: { state: 'live', staleSince: null },
      section: 'now',
      at: null,
      returnHref: '/p/x/now',
      children: body,
      ...props,
    },
  })
}

afterEach(() => {
  detail.close()
  vi.useRealTimers()
})

describe('top bar (UX §2)', () => {
  it('shows project, observe tag, run state, questions for you and link state', () => {
    shell()
    expect(screen.getByTestId('project-name').textContent).toContain('Basket')
    expect(screen.getByTestId('observe-tag').textContent).toBe('observing')
    expect(screen.getByTestId('run-state').textContent?.replace(/\s+/g, ' ')).toContain('Working · 2 agents')
    expect(screen.getByTestId('for-you-count').textContent).toContain('1')
    expect(screen.getByTestId('link-state').textContent).toBe('Live')
  })

  it('has no observe tag in operate mode and no count when nothing needs you', () => {
    shell({ project: { ...project, mode: 'operate', questionsForYou: 0 } })
    expect(screen.queryByTestId('observe-tag')).toBeNull()
    expect(screen.queryByTestId('for-you-count')).toBeNull()
  })

  it('without a project shows no navigation', () => {
    shell({ project: null, section: undefined })
    expect(screen.queryByTestId('project-nav')).toBeNull()
    expect(screen.getByRole('link', { name: 'Ratchet: all projects' })).toBeTruthy()
  })

  it('switches the theme and remembers it', async () => {
    shell()
    const before = theme.value
    await fireEvent.click(screen.getByTestId('theme-toggle'))
    expect(document.documentElement.dataset.theme).toBe(before === 'dark' ? 'light' : 'dark')
    expect(localStorage.getItem('ratchet-ui.theme')).toBe(theme.value)
    theme.set('dark')
  })
})

describe('navigation', () => {
  it('marks the current section and badges Now and Activity', () => {
    shell({ section: 'steer' })
    expect(screen.getByTestId('nav-steer').getAttribute('aria-current')).toBe('page')
    expect(screen.getByTestId('nav-now').getAttribute('aria-current')).toBeNull()
    expect(screen.getByLabelText('1 for you')).toBeTruthy()
    expect(screen.getByLabelText('2 commands waiting')).toBeTruthy()
    expect(screen.getByTestId('nav-work').getAttribute('href')).toBe('/p/basket-demo/work')
  })

  it('keeps the history moment in every link', () => {
    shell({ at: '2026-11-18T10:00:00Z' })
    expect(screen.getByTestId('nav-work').getAttribute('href')).toContain('?at=2026-11-18T10%3A00%3A00Z')
    expect(screen.getByTestId('history-banner').textContent).toContain('Return to now')
  })
})

describe('connection banners (UX-5)', () => {
  it('says the data is stale and how old it is while offline', () => {
    vi.useFakeTimers({ now: 100_000 })
    shell({ link: { state: 'offline', staleSince: 88_000 } })
    expect(screen.getByTestId('stale-banner').textContent).toContain('showing the state as of 12 s ago')
  })

  it('says "a moment ago" rather than "0 s ago" just after the link dropped', () => {
    vi.useFakeTimers({ now: 100_000 })
    shell({ link: { state: 'offline', staleSince: 99_600 } })
    const text = screen.getByTestId('stale-banner').textContent ?? ''
    expect(text).toContain('showing the state as of a moment ago')
    expect(text).not.toContain('0 s ago')
  })

  it('asks for a reload on a protocol mismatch', () => {
    shell({ link: { state: 'incompatible', staleSince: null } })
    expect(screen.getByTestId('reload-banner').textContent).toContain('Reload')
  })
})

describe('detail panel', () => {
  it('opens with content, links to its page and closes on Escape', async () => {
    shell()
    const onclose = vi.fn()
    detail.open({
      key: 'task:T0001',
      title: 'T0001 Jump',
      href: '/p/x/tasks/T0001',
      body: createRawSnippet(() => ({ render: () => '<p>task summary</p>' })),
      onclose,
    })
    flushSync()
    const panel = screen.getByTestId('detail-panel')
    expect(panel.textContent).toContain('task summary')
    expect(screen.getByRole('link', { name: 'Open as page' }).getAttribute('href')).toBe('/p/x/tasks/T0001')
    await fireEvent.keyDown(panel, { key: 'Escape' })
    expect(screen.queryByTestId('detail-panel')).toBeNull()
    expect(onclose).toHaveBeenCalledOnce()
  })

  it('resizes with the keyboard within its bounds', async () => {
    shell()
    detail.open({ key: 'k', title: 'x', body })
    flushSync()
    const handle = screen.getByRole('separator', { name: 'Resize the detail panel' })
    const before = detail.width
    await fireEvent.keyDown(handle, { key: 'ArrowLeft' })
    expect(detail.width).toBe(Math.min(760, before + 24))
    for (let i = 0; i < 40; i++) await fireEvent.keyDown(handle, { key: 'ArrowRight' })
    expect(detail.width).toBe(320)
  })
})

describe('RouteView', () => {
  it('shows the designed not-found state for unknown routes', () => {
    render(RouteView, { props: { match: null, pathname: '/p/abc/nowhere' } })
    expect(screen.getByTestId('not-found').textContent).toContain('/p/abc/nowhere')
    expect(screen.getByRole('link', { name: "Open this project's Now page" }).getAttribute('href')).toBe('/p/abc/now')
  })

  it('shows a skeleton while a lazy view loads, then the view', async () => {
    let resolve: (value: { default: typeof CountingView }) => void = () => {}
    const match: Match = {
      route: { path: '/p/:project/work', title: 'Work', load: () => new Promise((r) => (resolve = r)) },
      params: { project: 'x' },
    }
    render(RouteView, { props: { match, pathname: '/p/x/work' } })
    expect(screen.getByRole('status', { name: 'Loading Work' })).toBeTruthy()
    resolve({ default: CountingView })
    await vi.waitFor(() => expect(screen.getByTestId('counting')).toBeTruthy())
  })

  it('says when a lazy view fails to load and retries', async () => {
    let calls = 0
    const match: Match = {
      route: {
        path: '/p/:project/work',
        title: 'Work',
        load: () =>
          ++calls === 1 ? Promise.reject(new Error('chunk missing')) : Promise.resolve({ default: CountingView }),
      },
      params: { project: 'x' },
    }
    render(RouteView, { props: { match, pathname: '/p/x/work' } })
    await vi.waitFor(() => expect(screen.getByTestId('error-state').textContent).toContain('chunk missing'))
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await vi.waitFor(() => expect(screen.getByTestId('counting')).toBeTruthy())
    expect(calls).toBe(2)
  })
})
