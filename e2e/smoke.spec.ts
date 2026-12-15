import { expect, test } from '@playwright/test'

test('the client loads, reads health and goes live over WebSocket', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('link', { name: 'Ratchet: all projects' })).toBeVisible()
  await expect(page.getByTestId('link-state')).toHaveText('Live')
})

test('deep links fall back to the single-page app', async ({ page }) => {
  await page.goto('/p/anything/tasks/T0001')
  await expect(page.getByTestId('topbar')).toBeVisible()
  await expect(page.getByTestId('project-nav')).toBeVisible()
})
