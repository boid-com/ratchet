import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { buildScenario, type Scenario } from '../tools/sandbox/scenarios.ts'
import { addProject, WRITE_HEADERS } from './support/projects.ts'
import { startUiServer, type UiServer } from './support/server.ts'

/**
 * The Task page in operate mode, through the product server on a sandbox driven by the vendored Ratchet
 * (lane R's audit: TSK-6 was proven observe-only, and Drop was never pressed). Every Ratchet process the
 * server starts gets an `XDG_CACHE_HOME` inside the sandbox (ruling 1).
 */
let scenario: Scenario | null = null
let ui: UiServer | null = null

test.afterEach(async () => {
  await ui?.close()
  ui = null
  await scenario?.sandbox.dispose()
  scenario = null
})

test('TSK-6 a reviewer-added check is dropped from the Task page: Drop appears when the project is switched to operate, says what it means, and Ratchet removes the check', async ({
  page,
  request,
}) => {
  scenario = await buildScenario('review-failed')
  const s = scenario.sandbox
  ui = await startUiServer({ env: { XDG_CACHE_HOME: join(s.root, 'cache') } })
  const id = await addProject(request, ui, { repo: s.repo, mode: 'observe' })
  await page.goto(`${ui.url}/p/${id}/tasks/mul`)
  const check = page.getByTestId('reviewer-check')
  await expect(check).toHaveCount(1)
  await expect(check).toContainText('guards statement 2: mul(-2, 3) returns -6')
  // Observe-only: the check is listed, nothing can be dropped.
  await expect(page.getByTestId('drop-check-press')).toHaveCount(0)

  // The owner switches the project to operate while the page is open: Drop appears without a reload.
  const patched = await request.patch(`${ui.url}/api/projects/${id}`, {
    headers: WRITE_HEADERS,
    data: { mode: 'operate' },
  })
  expect(patched.ok()).toBe(true)
  await expect(page.getByTestId('drop-check-press')).toHaveCount(1)

  await page.getByTestId('drop-check-press').click()
  const dialog = page.locator('dialog[open][data-testid="drop-check-confirm"]')
  await expect(dialog.getByTestId('confirm-consequence')).toHaveText(
    'Later tries of mul will no longer have to pass V1.',
  )
  await dialog.getByTestId('confirm-button').click()
  await expect(check).toHaveCount(0)
  expect((s.task('mul') as unknown as { extraChecks: unknown[] }).extraChecks).toEqual([])
  expect(s.journal().filter((e) => e.type === 'human.action' && e.action === 'task.drop-check')).toMatchObject([
    { taskId: 'mul', by: 'ui:owner' },
  ])
})
