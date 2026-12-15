import { join } from 'node:path'
import AxeBuilder from '@axe-core/playwright'
import { expect, type Page, test, type WebSocketRoute } from '@playwright/test'
import { createSandbox } from '../tools/sandbox/index.ts'
import { buildScenario, type Scenario } from '../tools/sandbox/scenarios.ts'
import { addProject, WRITE_HEADERS } from './support/projects.ts'
import { startUiServer, type UiServer } from './support/server.ts'

/**
 * Lane R audit UX-4, UX-5, UX-6: what was proven on a few pages, swept over every route of the product
 * server on a real sandbox (a finished try, an open question): WCAG AA in both themes, the stale state and
 * the catch-up when the connection drops, and one designed state for a project the server does not have.
 */
test.describe.configure({ mode: 'serial' })

let scenario: Scenario
let ui: UiServer
let id = ''

test.beforeAll(async ({ request }) => {
  scenario = await buildScenario('blocked-question')
  ui = await startUiServer({ env: { XDG_CACHE_HOME: join(scenario.sandbox.root, 'cache') } })
  id = await addProject(request, ui, { repo: scenario.sandbox.repo, mode: 'operate' })
})

test.afterAll(async () => {
  await ui?.close()
  await scenario?.sandbox.dispose()
})

/** Every route of ruling 13 with the view it must show. */
const routes = () => [
  { path: '/', view: 'projects-page' },
  { path: '/projects/new', view: 'new-project-page' },
  ...[
    ['now', 'now-page'],
    ['work', 'work-page'],
    ['tasks/add', 'task-page'],
    ['agents', 'agents-page'],
    ['runs/add.a1.worker', 'run-page'],
    ['review', 'review-page'],
    ['steer', 'steer-page'],
    ['activity', 'activity-page'],
    ['settings', 'settings-page'],
  ].map(([rest, view]) => ({ path: `/p/${id}/${rest}`, view: view as string })),
]

async function open(page: Page, route: { path: string; view: string }): Promise<void> {
  await page.goto(`${ui.url}${route.path}`)
  await expect(page.getByTestId(route.view)).toBeVisible()
  await expect(page.getByTestId('link-state')).toHaveText('Live')
}

for (const theme of ['dark', 'light'] as const) {
  test(`UX-4 every route meets WCAG AA in the ${theme} theme, on real data`, async ({ page }) => {
    test.setTimeout(120_000)
    await page.addInitScript((value) => localStorage.setItem('ratchet-ui.theme', value), theme)
    const failures: string[] = []
    for (const route of routes()) {
      await open(page, route)
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
      const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze()
      for (const v of results.violations) {
        failures.push(`${route.path} ${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)
      }
    }
    expect(failures, failures.join('\n')).toEqual([])
  })
}

test('UX-5 on every route a dropped connection is said, the last state stays on screen, and it catches up by itself', async ({
  page,
}) => {
  test.setTimeout(180_000)
  // The browser's socket goes through a proxy to the real server, so the test can cut it and let it back.
  let allow = true
  const open_: WebSocketRoute[] = []
  await page.routeWebSocket(/\/ws/, (ws) => {
    if (!allow) {
      void ws.close({ code: 4000, reason: 'cut by the test' })
      return
    }
    ws.connectToServer()
    open_.push(ws)
  })
  for (const route of routes()) {
    await open(page, route)
    allow = false
    for (const ws of open_.splice(0)) await ws.close({ code: 4000, reason: 'cut by the test' })
    await expect(page.getByTestId('stale-banner'), route.path).toContainText('Reconnecting')
    await expect(page.getByTestId(route.view), route.path).toBeVisible()
    allow = true
    await expect(page.getByTestId('link-state'), route.path).toHaveText('Live', { timeout: 20_000 })
    await expect(page.getByTestId('stale-banner'), route.path).toHaveCount(0)
  }
})

test('UX-3 on every route no control works by pointer only, and keyboard focus is always visible', async ({ page }) => {
  test.setTimeout(120_000)
  const problems: string[] = []
  for (const route of routes()) {
    await open(page, route)
    // Anything with a pointer cursor is a control, or inside one, or labels one.
    const pointerOnly = await page.evaluate(() => {
      const reachable = (el: Element | null): boolean => {
        for (let at = el; at; at = at.parentElement) {
          if (at.matches('a[href],button,input,select,textarea,summary,label,[tabindex]:not([tabindex="-1"])'))
            return true
        }
        return false
      }
      return [...document.querySelectorAll('body *')]
        .filter((el) => {
          const box = el.getBoundingClientRect()
          return getComputedStyle(el).cursor === 'pointer' && box.width > 0 && box.height > 0 && !reachable(el)
        })
        .map((el) => `${el.tagName.toLowerCase()} "${(el.textContent ?? '').trim().slice(0, 40)}"`)
    })
    for (const what of pointerOnly) problems.push(`${route.path}: pointer only: ${what}`)
    // Tab through the page: focus moves, and every stop shows where it is.
    const stops = new Set<string>()
    for (let i = 0; i < 30; i++) {
      await page.keyboard.press('Tab')
      const stop = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null
        if (!el || el === document.body) return null
        const style = getComputedStyle(el)
        const shown =
          (style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0) || style.boxShadow !== 'none'
        const name = `${el.tagName.toLowerCase()} "${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 30)}"`
        return { name, shown }
      })
      if (stop === null) continue
      stops.add(stop.name)
      if (!stop.shown) problems.push(`${route.path}: focus not visible on ${stop.name}`)
    }
    if (stops.size < 5) problems.push(`${route.path}: Tab reached only ${stops.size} controls`)
  }
  expect([...new Set(problems)], [...new Set(problems)].join('\n')).toEqual([])
})

test('UX-6 a project with nothing yet says so in each view; while the server has not answered, each view shows that it is loading, never that it is empty', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000)
  const empty = await createSandbox()
  try {
    const other = await addProject(request, ui, { repo: empty.repo, mode: 'operate' })
    // What each view says when there is nothing yet (its designed empty state).
    const nothingYet: Record<string, string> = {
      now: 'Nothing is finished yet.',
      work: 'No tasks yet',
      agents: 'No agent has run yet',
      review: 'Nothing finished yet',
    }
    const sections = ['now', 'work', 'agents', 'review', 'steer', 'activity', 'settings']
    const busy = page.locator('main [data-testid="skeleton"], main [aria-busy="true"]')
    for (const section of sections) {
      await page.goto(`${ui.url}/p/${other}/${section}`)
      const words = nothingYet[section]
      if (words) await expect(page.locator('main'), section).toContainText(words)
      await expect(busy, `${section} still loading`).toHaveCount(0, { timeout: 10_000 })
    }
    // Every answer of the server held back for 3 s.
    await page.route('**/api/**', async (route) => {
      await new Promise((settle) => setTimeout(settle, 3000))
      await route.continue()
    })
    await page.routeWebSocket(/\/ws/, (ws) => {
      const server = ws.connectToServer()
      server.onMessage((message) => setTimeout(() => ws.send(message), 3000))
    })
    for (const section of sections) {
      await page.goto(`${ui.url}/p/${other}/${section}`)
      await expect(busy.first(), `${section} loading`).toBeVisible()
      const text = (await page.locator('main').textContent()) ?? ''
      for (const words of Object.values(nothingYet)) expect(text, `${section} while loading`).not.toContain(words)
    }
  } finally {
    await empty.dispose()
  }
})

test('UX-6 every page of a project this server does not have says so the same way, and a removed project says it went', async ({
  page,
  request,
}) => {
  for (const route of routes().slice(2)) {
    const path = route.path.replace(id, 'nowhere-00000000')
    await page.goto(`${ui.url}${path}`)
    const state = page.getByTestId('project-unknown')
    await expect(state, path).toContainText('There is no project called nowhere-00000000 on this server')
    await expect(state.getByRole('link', { name: 'All projects' }), path).toHaveAttribute('href', '/')
    await expect(page.getByTestId(route.view), path).toHaveCount(0)
  }
  // Removed while its page is open: the page says it went, not that it never was.
  await open(page, { path: `/p/${id}/work`, view: 'work-page' })
  const removed = await request.delete(`${ui.url}/api/projects/${id}`, { headers: WRITE_HEADERS })
  expect(removed.ok()).toBe(true)
  await expect(page.getByTestId('project-gone')).toContainText('This project is no longer here')
  await expect(page.getByTestId('project-gone')).toContainText('Its files were not touched.')
})
