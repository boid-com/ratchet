import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { createSandbox, type Sandbox } from '../tools/sandbox/index.ts'
import { addProject } from './support/projects.ts'
import { startUiServer, type UiServer } from './support/server.ts'

/**
 * NOW-4 (FU2 item 4): the coach's and the planner's lanes on Now, from a real Ratchet run of a sandbox with
 * scripted agents (until now proven on a mock only). The scripted coach and planner take a few seconds
 * (`roleSteps`), as a real one does, so the lane is there to be seen.
 */

let sandbox: Sandbox | null = null
let ui: UiServer | null = null

test.afterEach(async () => {
  await ui?.close()
  ui = null
  await sandbox?.dispose()
  sandbox = null
})

/** The page on the sandbox, observe-only: the test only watches what Ratchet does. */
async function watch(s: Sandbox, request: Parameters<typeof addProject>[0]): Promise<string> {
  ui = await startUiServer({ env: { XDG_CACHE_HOME: join(s.root, 'cache') } })
  const id = await addProject(request, ui, { repo: s.repo, mode: 'observe' })
  return `${ui.url}/p/${id}`
}

test('NOW-4 the coach working before a retry has its lane: Coach, the task, what it does in words', async ({
  page,
  request,
}) => {
  test.setTimeout(180_000)
  sandbox = await createSandbox({
    roleSteps: 80,
    stepMs: 100,
    config: { tick: { maxAttempts: 1 }, roles: { coach: 'worker' } },
  })
  await sandbox.addTask('add', { worker: 'fail-then-solve' })
  // Try 1 fails its check; the coach runs before try 2.
  await sandbox.tickToEnd()
  expect(sandbox.task('add').attempts).toHaveLength(1)
  const base = await watch(sandbox, request)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${base}/now`)
  const tick = sandbox.tick()
  const lane = page.locator('[data-testid^="lane-"][data-kind="coach"]')
  await expect(lane).toBeVisible({ timeout: 60_000 })
  await expect(lane.locator('.role')).toHaveText('Coach')
  await expect(lane).toContainText('add')
  await expect(lane).toContainText('Working out why the last try failed and what to do next')
  await expect(lane.getByRole('link')).toHaveAttribute('href', /\/tasks\/add$/)
  // Ratchet drops try 2's worker activity while its coach works: that try has not ended, and try 1's
  // failure is not shown under it.
  await expect(page.getByTestId('lane-ended')).toHaveCount(0)
  await page.screenshot({ path: 'test-results/shots/now/coach-lane-1440.png' })
  // Then try 2's worker, and the coach's lane goes.
  await expect(page.locator('[data-testid^="lane-"][data-kind="worker"]')).toBeVisible({ timeout: 60_000 })
  expect((await tick.done).code).toBe(0)
  await expect(lane).toHaveCount(0, { timeout: 30_000 })
  // Ratchet itself records that the coach ran for this task.
  expect(sandbox.journal().some((event) => event.type === 'coach.result' && event.taskId === 'add')).toBe(true)
})

test('NOW-4 the planner planning the next tasks has its lane, said once', async ({ page, request }) => {
  test.setTimeout(180_000)
  sandbox = await createSandbox({
    roleSteps: 80,
    stepMs: 100,
    config: { roles: { planner: 'worker' }, plan: { auto: true, autoWhenEmpty: true } },
  })
  const base = await watch(sandbox, request)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${base}/now`)
  // No task yet: the cycle asks the planner for the first ones.
  const tick = sandbox.tick()
  const lane = page.locator('[data-testid^="lane-"][data-kind="plan"]')
  await expect(lane).toBeVisible({ timeout: 60_000 })
  await expect(lane.locator('.role')).toHaveText('Planner')
  await expect(lane).toContainText('Planning the next tasks')
  // Ratchet's detail says the same words: the lane says them once.
  expect(((await lane.textContent()) ?? '').match(/planning the next tasks/gi)).toHaveLength(1)
  await page.screenshot({ path: 'test-results/shots/now/planner-lane-1440.png' })
  await tick.done
  await expect(lane).toHaveCount(0, { timeout: 30_000 })
  // Ratchet itself records that the planner ran.
  expect(sandbox.journal().some((event) => event.type === 'plan.result')).toBe(true)
})
