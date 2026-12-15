import { render, screen } from '@testing-library/svelte'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RouteDef } from '../../src/router.ts'
import RouteView from '../../src/shell/RouteView.svelte'

/** Lane F's issue `lane-f-review-pin-recreates-page.md`: moving between two routes of one page keeps it mounted. */
const mounts = () => (globalThis as { routeViewMounts?: number }).routeViewMounts ?? 0

beforeEach(() => {
  ;(globalThis as { routeViewMounts?: number }).routeViewMounts = 0
})

async function move(a: RouteDef, b: RouteDef): Promise<void> {
  const view = render(RouteView, { props: { match: { route: a, params: { project: 'p' } }, pathname: '/p/p/review' } })
  await screen.findByTestId('counting')
  await view.rerender({
    match: { route: b, params: { project: 'p', commit: 'abc1234' } },
    pathname: '/p/p/review/abc1234',
  })
  await vi.waitFor(() => expect(screen.getByTestId('counting').textContent).toBe('abc1234'))
}

describe('RouteView', () => {
  it('keeps a page mounted when its two routes share one loader (review → review/:commit)', async () => {
    const load = () => import('../fixtures/CountingView.svelte')
    await move(
      { path: '/p/:project/review', title: 'Review', load },
      { path: '/p/:project/review/:commit', title: 'Review', load },
    )
    expect(mounts()).toBe(1)
  })

  it('mounts a page anew for a route with a loader of its own (the control)', async () => {
    await move(
      { path: '/p/:project/review', title: 'Review', load: () => import('../fixtures/CountingView.svelte') },
      { path: '/p/:project/review/:commit', title: 'Review', load: () => import('../fixtures/CountingView.svelte') },
    )
    expect(mounts()).toBe(2)
  })
})
