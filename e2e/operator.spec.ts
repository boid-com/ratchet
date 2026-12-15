/**
 * The public walkthrough uses only the three Basket tasks and a scripted transcript.
 * No recorded run, local checkout, credentials or agent account is needed.
 */
import AxeBuilder from '@axe-core/playwright'
import { expect, type Page, test } from '@playwright/test'
import type { ActionSpec, ProjectView, RunEventsPage } from '../packages/shared/src/index.ts'
import {
  activity,
  health,
  project,
  runState,
  supervisor,
  task,
  view,
} from '../packages/web/test/fixtures/project-view.ts'
import { mockHub } from './helpers/mock-hub.ts'

const id = 'basket-12345678'
const route = `/p/${id}/now`
const runId = 'quantities.a1.worker'
const feedback = 'Rechecking quantities after refresh.'
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

function basket(mode: 'observe' | 'operate' = 'operate'): ProjectView {
  return view({
    project: project({ id, name: 'Basket', repo: '/demo/basket', stateDir: '/demo/basket/.ratchet', mode }),
    runState: runState({ state: 'working', agents: 1, since: ago(8) }),
    supervisor: supervisor({
      lastCycle: { tick: 3, startedAt: ago(15), endedAt: ago(12), ending: 'end' },
      lock: {
        mode: 'tick',
        pid: 42,
        host: 'desktop',
        startedAt: ago(8),
        heartbeatAt: ago(0),
        alive: true,
        stale: false,
      },
    }),
    health: health({ suite: { state: 'passing', since: ago(12), lastRunAt: ago(12) } }),
    tasks: [
      task({ id: 'checkout', title: 'Add a checkout button' }),
      task({
        id: 'empty',
        title: 'Show an empty basket',
        status: 'accepted',
        tries: 1,
        accepted: { at: ago(12), commit: 'fa7c410' },
      }),
      task({
        id: 'quantities',
        title: 'Keep quantities on refresh',
        status: 'running',
        tries: 1,
        running: { n: 1, startedAt: ago(8) },
      }),
    ],
    activities: [
      activity({
        id: 'writing',
        taskId: 'quantities',
        where: 'this computer',
        attempt: 1,
        startedAt: ago(8),
        limitSeconds: 1800,
      }),
    ],
    runOrder: { entries: [{ taskId: 'checkout', position: 1, waitsFor: null }] },
  })
}

function transcript(): RunEventsPage {
  return {
    run: {
      id: runId,
      project: id,
      role: 'worker',
      purpose: 'worker',
      taskId: 'quantities',
      attempt: 1,
      record: null,
      variant: null,
      runtime: 'dsh',
      runner: 'local',
      model: null,
      sessionId: null,
      cwd: null,
      startedAt: ago(8),
      endedAt: null,
      limitSeconds: 1800,
      status: 'running',
      ended: null,
      killReason: null,
      outcome: null,
      usage: {
        inputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        outputTokens: null,
        totalTokens: null,
        usd: null,
        toolCalls: 4,
        toolErrors: null,
        usdEstimated: false,
      },
      steered: false,
      sources: [],
    },
    events: [
      {
        id: 'm1',
        run: runId,
        source: 'dsh-session',
        seq: 1,
        part: 0,
        ts: ago(1),
        tsObserved: null,
        turn: 1,
        step: 1,
        parentCallId: null,
        truncated: false,
        cut: 0,
        kind: 'message',
        role: 'assistant',
        origin: 'model',
        sourceKind: null,
        fixed: null,
        text: feedback,
        chars: feedback.length,
      },
    ],
    more: { before: false, after: false },
  }
}

async function open(page: Page, mode: 'observe' | 'operate' = 'operate') {
  const actions: ActionSpec[] = (['run.pause', 'run.stop', 'task.tell', 'task.edit'] as const).map((name) => ({
    name,
    label: name,
    lock: 'no-lock',
    capability: null,
    consequence: 'Apply to this run.',
    confirm: name === 'run.stop',
    available: true,
    unavailableReason: null,
  }))
  await page.route('**/api/projects/*/summary/last-look', (request) =>
    request.fulfill({ json: { at: null, summary: null } }),
  )
  await mockHub(page, {
    views: { [id]: basket(mode) },
    actions: mode === 'operate' ? actions : [],
    runs: { [runId]: transcript() },
  })
  await page.goto(route)
  await expect(page.getByTestId('lane-steps')).toContainText(feedback)
}

for (const theme of ['dark', 'light'] as const) {
  for (const width of [1440, 390]) {
    test(`Basket handover at ${width}px in ${theme} mode`, async ({ page }) => {
      const errors: string[] = []
      page.on('pageerror', (e) => errors.push(e.message))
      page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text())
      })
      await page.addInitScript((value) => localStorage.setItem('ratchet-ui.theme', value), theme)
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
      await open(page)
      await expect(page.getByText('Keep quantities on refresh', { exact: true })).toHaveCount(1)
      await expect(page.getByText('Show an empty basket', { exact: true })).toHaveCount(1)
      await expect(page.getByText('Add a checkout button', { exact: true })).toHaveCount(1)
      await expect(page.getByTestId('guide-worker')).toHaveAttribute('href', `/p/${id}/tasks/quantities#guidance-text`)
      await expect(page.getByRole('button', { name: 'Edit Add a checkout button' })).toBeVisible()
      await expect(page.getByTestId('next-checkout')).toBeInViewport()
      await expect(page.getByTestId('statement-use').getByRole('link', { name: 'View result' })).toHaveAttribute(
        'href',
        `/p/${id}/review/fa7c410`,
      )
      await expect(page.getByTestId('health-stats')).toHaveCount(0)
      await expect(page.getByTestId('commands-waiting')).toHaveCount(0)
      await expect(page.getByTestId('progress')).toHaveCount(0)
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      await page.screenshot({
        path: `test-results/shots/operator/basket-${theme}-${width}.png`,
        animations: 'disabled',
      })
      const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze()
      expect(results.violations.map((v) => [v.id, v.nodes.map((n) => n.target)])).toEqual([])
      if (width === 390) {
        await expect(page.getByTestId('nav-settings')).toBeHidden()
        await page.getByTestId('nav-more').click()
        await expect(page.getByTestId('nav-settings')).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(page.getByTestId('nav-settings')).toBeHidden()
      }
      expect(errors).toEqual([])
    })
  }
}

test('Watching keeps task details accessible without change controls', async ({ page }) => {
  await open(page, 'observe')
  await expect(page.getByTestId('observe-tag')).toBeVisible()
  await expect(page.getByTestId('guide-worker')).toHaveCount(0)
  await expect(page.getByTestId('up-next').getByRole('button')).toHaveCount(0)
  await expect(page.getByTestId('run-controls')).toHaveCount(0)
  await expect(page.getByTestId('next-checkout').getByRole('link')).toHaveAttribute('href', `/p/${id}/tasks/checkout`)
})

test('Basket from edit to feedback on a real disposable project @slow', async ({ page }) => {
  test.setTimeout(150_000)
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  const { createSandbox } = await import('../tools/sandbox/index.ts')
  const { startRatchetUi } = await import('../packages/server/src/compose.ts')
  const { join } = await import('node:path')
  const basket = await createSandbox({
    template: 'basket',
    agents: 'scripted',
    workerFormat: 'dsh-json',
    config: { tick: { maxAttempts: 1 } },
  })
  let ui: Awaited<ReturnType<typeof startRatchetUi>> | undefined
  const capture = async (name: string, mobile = false) => {
    for (const width of mobile ? [1440, 390] : [1440]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
      await page.evaluate(() => window.scrollTo(0, 0))
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      await page.screenshot({ path: `test-results/shots/operator/${name}-light-${width}.png`, animations: 'disabled' })
    }
    if (mobile) await page.setViewportSize({ width: 1440, height: 900 })
  }
  try {
    await basket.addTask('empty')
    await basket.tickToEnd()
    await basket.addTask('quantities', { worker: 'solve-slowly', steps: 50, stepMs: 400 })
    await basket.addTask('checkout')
    ui = await startRatchetUi({
      settings: {
        host: '127.0.0.1',
        port: 0,
        previewPort: 0,
        user: 'demo',
        allowedHosts: [],
        requireLogin: false,
        observeOnly: false,
        dataDir: join(basket.root, 'ui'),
        consoleClaude: join(basket.root, 'console-disabled'),
      },
      candidates: { searchRoots: [], systemdDirs: [], ratchetCache: basket.cacheHome },
      commands: { scheduleAllowed: () => false },
    })
    const entry = await ui.registry.add({
      repo: basket.repo,
      mode: 'operate',
      sessionsRoots: [join(basket.dshHome, 'sessions')],
      ratchet: { cacheHome: basket.cacheHome },
    })
    ui.registry.patch(entry.id, { name: 'Basket' })
    const base = `${ui.server.url}/p/${entry.id}`
    await page.addInitScript(() => localStorage.setItem('ratchet-ui.theme', 'light'))
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${base}/now`)
    const next = page.getByTestId('next-checkout')
    await next.getByRole('button', { name: 'Edit Add a checkout button' }).click()
    const editor = page.getByTestId('task-form-edit')
    await expect(editor.getByTestId('field-title')).toHaveValue('Add a checkout button')
    const improved = 'Show the item count on the checkout button'
    await editor.getByTestId('field-title').fill(improved)
    await capture('edit', true)
    await editor.getByTestId('form-save').click()
    await expect(editor.getByTestId('form-status')).toContainText(/done/i)
    expect(basket.task('checkout').title).toBe(improved)
    await page.keyboard.press('Escape')
    await expect(editor).toHaveCount(0)
    await expect(next).toContainText(improved)
    await capture('edited')
    const cycle = basket.tick()
    await basket.until((journal) => journal.find((e) => e.type === 'attempt.start' && e.taskId === 'quantities'))
    await page.getByTestId('guide-worker').click()
    await expect(page).toHaveURL(/tasks\/quantities#guidance-text$/)
    const guide = page.getByTestId('guidance-text')
    await expect(guide).toBeInViewport()
    await guide.fill('Keep the quantities when a customer reloads the page. Ignore invalid counts.')
    await expect(page.getByTestId('guidance-send')).toBeEnabled()
    await expect(page.getByTestId('transcript-row').first()).toBeVisible()
    await capture('guide', true)
    await page.getByTestId('guidance-send').click()
    await expect(page.getByTestId('guidance-message')).toContainText('Ignore invalid counts.')
    await capture('guided')
    await cycle.done
    for (const [route, ready] of [
      ['work', 'work-filters'],
      ['review', 'feedback-open'],
      ['steer', 'steer-tabs'],
      ['activity', 'activity-page'],
      ['settings', 'versions'],
    ] as const) {
      await page.goto(`${base}/${route}`)
      await expect(page.getByTestId(ready).first()).toBeVisible()
      await capture(route.split('?')[0] ?? route, true)
      if (route === 'review') {
        await page.getByTestId('feedback-open').first().click()
        await page
          .getByTestId('feedback-text')
          .first()
          .fill('Let the shopper remove one item without clearing the basket.')
        await page.getByTestId('feedback-save').first().click()
        await expect(page.getByTestId('feedback-send').first()).toBeVisible()
        await capture('review-feedback', true)
      }
    }
    expect(errors).toEqual([])
  } finally {
    try {
      await ui?.close()
    } finally {
      await basket.dispose()
    }
  }
})
