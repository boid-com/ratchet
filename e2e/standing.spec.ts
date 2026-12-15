/**
 * RS-2 (docs/briefs/RUN-STATES-BRIEF.md) at 1280 px, on the product server with real Ratchet runs (no
 * hand-written records): a person's own halt with a notification set, then the run paused and resumed; the
 * standing first on Now, the remedy's button linked, the table row and the tab title. The same at 390 px, a
 * halt by an outside change with its records one tap away: `e2e/phone.spec.ts`.
 */
import { RATCHET_BIN } from '../tools/sandbox/ratchet.ts'
import { addProject, expect, shoot, test } from './support/fixtures.ts'
import { standingReadsWhole } from './support/standing.ts'

test("RS-2 at 1280 px: a person's own halt with a notification set, then paused; the table row says so", async ({
  page,
  ui,
  request,
  sandbox,
}) => {
  const s = await sandbox({ config: { notify: { cmd: 'true' } } })
  await s.addTask('add')
  const halted = s.ratchet(['halt', 'stopped to look at the plan'])
  expect(halted.code, halted.stderr).toBe(0)

  // Registered with the release it runs, as a real project is: the remedy then reads as Ratchet's own words (RS-CMD).
  const id = await addProject(request, ui, {
    repo: s.repo,
    stateDir: s.stateDir,
    mode: 'operate',
    ratchet: { entry: RATCHET_BIN },
  })
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`${ui.url}/p/${id}/now`)
  const standing = page.getByTestId('standing')
  await expect(standing).toHaveAttribute('data-kind', 'halted')
  await expect(page.getByTestId('standing-why')).toContainText('A person stopped it.')
  await expect(page.getByTestId('remedy-command')).toHaveText(['ratchet unhalt'])
  await expect(page.getByTestId('standing-told')).toContainText('A notification goes out when the run stops')
  await expect(page.getByTestId('run-state')).toContainText('Stopped')
  await standingReadsWhole(page)
  await shoot(page, 'standing', 'desktop-person-halt')
  // The step the Supervisor panel's button already does links to that button.
  await page.getByTestId('remedy-button').getByRole('link', { name: 'Restart the run' }).click()
  await expect(page.getByTestId('run-restart')).toBeInViewport()

  await page.goto(ui.url)
  const row = page.getByRole('row').filter({ has: page.getByTestId(`project-${id}`) })
  await expect(row).toContainText('Stopped')
  await expect(page.getByTestId(`waits-${id}`)).toBeVisible()

  // Let go, then paused: the standing follows the run live.
  expect(s.ratchet(['unhalt']).code).toBe(0)
  expect(s.ratchet(['pause']).code).toBe(0)
  await page.goto(`${ui.url}/p/${id}/now`)
  await expect(standing).toHaveAttribute('data-kind', 'paused', { timeout: 15_000 })
  await expect(standing.getByRole('heading', { level: 2 })).toHaveText('Paused')
  await expect(page.getByTestId('remedy-command')).toHaveText(['ratchet resume'])
  await expect(page).toHaveTitle(/^Paused · Now · /)

  expect(s.ratchet(['resume']).code).toBe(0)
  await expect(standing).toHaveAttribute('data-kind', 'moving', { timeout: 15_000 })
  await page.getByText('Notifications', { exact: true }).click()
  await expect(standing.getByRole('heading', { level: 2 })).toHaveText('No run blockers')
  await expect(page.getByTestId(`waits-${id}`)).toHaveCount(0)
})
