/**
 * The schedule in the browser (PRODUCT SET-4) for a sandbox project: a sandbox's cycles are run by its test or
 * demo, never by a timer (CLAUDE.md rule 3), so Settings offers neither Start nor Stop and says why, and the
 * queue refuses both. Every project a test may create is a sandbox, so the full Start and Stop path is proven
 * by `packages/server/test/schedule.test.ts`, whose server opts in for a stand-in `systemctl` and home.
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import AxeBuilder from '@axe-core/playwright'
import { addProject, expect, shoot, test, WRITE_HEADERS } from './support/fixtures.ts'

test('SET-4 a sandbox: Settings offers no schedule controls and says why; the queue refuses both actions', async ({
  page,
  ui,
  sandbox,
  request,
}) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  const s = await sandbox()
  const id = await addProject(request, ui, { repo: s.repo, mode: 'operate' })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${ui.url}/p/${id}/settings`)
  await expect(page.getByTestId('release-commands')).toContainText('this checkout')
  const panel = page.getByTestId('schedule')
  await expect(page.getByTestId('schedule-sandbox')).toContainText('never by a timer')
  await expect(panel.getByTestId('schedule-start-press')).toHaveCount(0)
  await expect(panel.getByTestId('schedule-stop-press')).toHaveCount(0)
  await expect(panel.getByTestId('schedule-interval')).toHaveCount(0)
  await shoot(page, 'schedule', 'sandbox')
  expect(errors).toEqual([])
  const axe = await new AxeBuilder({ page }).include('[data-testid="schedule"]').analyze()
  expect(axe.violations).toEqual([])

  for (const [action, params] of [
    ['schedule.start', { intervalSec: 120 }],
    ['schedule.stop', {}],
  ] as const) {
    const response = await request.post(`${ui.url}/api/projects/${id}/commands`, {
      headers: WRITE_HEADERS,
      data: { action, params },
    })
    expect(response.status(), action).toBe(403)
  }
  expect(existsSync(join(homedir(), '.config', 'systemd', 'user', `ratchet-tick-${id}.timer`))).toBe(false)
})
