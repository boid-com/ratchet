import AxeBuilder from '@axe-core/playwright'
import type { Page } from '@playwright/test'
import { addProject, expect, shoot, test } from './support/fixtures.ts'

/**
 * Capture recipes in the browser (PRODUCT REV-10; lane F, E8): the recipe is set on the Review page of a
 * project in operate mode; each new version gets its screenshots as previews on its entry; a failing recipe
 * is reported on its entry and holds nothing up. Product server, `demo-site` sandbox, real Ratchet.
 */
const RECIPE = [
  'node build.mjs',
  'node "$RATCHET_UI_SCREENSHOT" dist "$CAPTURE_OUT/home.png"',
  'node "$RATCHET_UI_SCREENSHOT" dist "$CAPTURE_OUT/home-phone.png" --width 390',
].join(' && ')

/** The recipe panel and the entry's capture line pass axe in both themes. */
async function accessible(page: Page): Promise<void> {
  for (const theme of ['dark', 'light']) {
    await page.evaluate((t) => {
      document.documentElement.dataset.theme = t
    }, theme)
    const axe = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .include('[data-testid="capture-recipe"]')
      .include('[data-testid="entry-capture"]')
      .analyze()
    expect(axe.violations.map((v) => `${theme}: ${v.id} (${v.nodes[0]?.target.join(' ')})`)).toEqual([])
  }
}

/** Open the recipe panel, write a command and save it. */
async function saveRecipe(page: Page, command: string): Promise<void> {
  const panel = page.getByTestId('capture-recipe')
  await expect(panel).toBeVisible()
  const toggle = panel.getByRole('button', { name: /Capture recipe/ })
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click()
  await panel.getByTestId('capture-command').fill(command)
  await panel.getByTestId('capture-save').click()
}

// Two journeys, each in its own sandbox, so that neither has to fit two Ratchet cycles and two recipe runs
// that start a browser into one test's time on a loaded machine (flaky issue for E8, 05:08).
test('E8 a recipe saved on the Review page captures the latest version: its entry shows the pictures', async ({
  page,
  ui,
  sandbox,
  request,
}) => {
  const s = await sandbox({ template: 'demo-site', config: { tick: { maxAttempts: 1 } } })
  await s.addTask('hero')
  const id = await addProject(request, ui, { repo: s.repo, mode: 'operate' })
  await test.step('the first version arrives', async () => {
    await page.goto(`${ui.url}/p/${id}/review`)
    await expect(page.getByTestId('review-page')).toBeVisible()
    await s.tickToEnd()
    await expect(page.getByTestId('review-entry')).toBeVisible()
  })
  await test.step('saving the recipe runs it on the latest version', async () => {
    await saveRecipe(page, RECIPE)
  })
  await test.step('the entry says so, then shows the two pictures', async () => {
    const entry = page.getByTestId('review-entry')
    await expect(entry.getByTestId('entry-capture')).toHaveAttribute('data-state', 'done')
    await expect(entry.getByTestId('entry-capture')).toContainText('made 2 files')
    await expect(entry.locator('[data-testid="preview-tile"][data-kind="image"]')).toHaveCount(2)
  })
  await shoot(page, 'captures', 'entry-with-captures')
  await accessible(page)
})

test('E8 a recipe runs on each new version by itself; a failing one is reported on its entry and holds nothing up', async ({
  page,
  ui,
  sandbox,
  request,
}) => {
  const s = await sandbox({ template: 'demo-site', config: { tick: { maxAttempts: 1 } } })
  await s.addTask('hero')
  await s.addTask('palette')
  const id = await addProject(request, ui, { repo: s.repo, mode: 'operate' })
  await test.step('the first version arrives; a recipe that fails is saved', async () => {
    await page.goto(`${ui.url}/p/${id}/review`)
    await s.tickToEnd()
    await expect(page.getByTestId('review-entry')).toBeVisible()
    await saveRecipe(page, 'echo "no browser here" >&2; exit 3')
  })
  await test.step('the next version is captured by itself; the task was accepted all the same', async () => {
    await s.tickToEnd()
    expect(s.task('palette').status).toBe('accepted')
    await expect(page.getByTestId('timeline-entry')).toHaveCount(2)
    await page.getByTestId('timeline-entry').last().click()
  })
  await test.step('its entry says why the recipe failed', async () => {
    const latest = page.getByTestId('review-entry')
    await expect(latest.getByTestId('entry-capture')).toHaveAttribute('data-state', 'failed')
    await expect(latest.getByTestId('entry-capture')).toContainText('exited with code 3')
    await expect(latest.getByTestId('entry-capture')).toContainText('Nothing waits for it')
  })
  await shoot(page, 'captures', 'entry-capture-failed')
  await accessible(page)
})

test('E8 an observe-only project shows no recipe form: a recipe would run a command', async ({
  page,
  ui,
  sandbox,
  request,
}) => {
  const s = await sandbox({ template: 'demo-site' })
  await s.addTask('hero')
  await s.tickToEnd()
  const id = await addProject(request, ui, { repo: s.repo })
  await page.goto(`${ui.url}/p/${id}/review`)
  const panel = page.getByTestId('capture-recipe')
  await panel.getByRole('button', { name: /Capture recipe/ }).click()
  await expect(panel.getByTestId('capture-observe')).toBeVisible()
  await expect(panel.getByTestId('capture-command')).toHaveCount(0)
})
