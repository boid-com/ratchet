/**
 * Journey I3.5 — review (WP I3; REV-1, REV-3, REV-6), on the real server with a `demo-site` sandbox: the
 * Review page is open when a try is accepted → the new version appears on the timeline without a reload →
 * its site opens in the sandboxed frame → a comment on it is sent as guidance → acknowledged from the entry,
 * the task is merged.
 */
import { addProject, expect, latency, shoot, test } from '../support/fixtures.ts'
import { hops } from './hops.ts'

test('I3.5 review: accepted work appears on the open Review page → its site in the frame → a comment sent as guidance → acknowledged @slow', async ({
  page,
  ui,
  sandbox,
  request,
}) => {
  const s = await sandbox({ template: 'demo-site', worker: 'solve' })
  await s.addTask('hero')
  const id = await addProject(request, ui, { repo: s.repo, mode: 'operate' })
  const hop = hops('review')

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${ui.url}/p/${id}/review`)
  await expect(page.getByTestId('review-page')).toBeVisible()
  await page.evaluate(() => Object.assign(window, { journeyWithoutReload: true }))
  await s.tickToEnd()
  const accepted = Date.now()
  expect(s.task('hero').status).toBe('accepted')
  const entry = page.getByTestId('timeline-entry').filter({ hasText: 'hero' })
  await expect(entry.first()).toBeVisible()
  latency(accepted, Date.now(), 2000, 'I3.5 a try accepted → its version on the open Review page')

  await entry.first().click()
  const shown = page.getByTestId('review-entry')
  await shown.getByTestId('preview-tile').first().click()
  await expect(page.frameLocator('[data-testid="site-frame"]').locator('h1')).toContainText('Riverside Park')
  hop.done('the version → its site in the frame')
  await shoot(page, 'journeys', 'review-site')

  // A comment on this version becomes guidance: saved with the route proposed for it, then sent.
  const feedback = shown.getByTestId('feedback-panel')
  await feedback.getByTestId('feedback-open').click()
  await feedback.getByTestId('feedback-text').fill('Make the hero headline larger.')
  await feedback.getByTestId('feedback-save').click()
  await expect(feedback.getByTestId('feedback-route').first()).toBeVisible()
  await feedback.getByTestId('feedback-send').click()
  await expect(feedback.getByTestId('feedback-sent')).toBeVisible()
  hop.done('a comment on the version → sent as guidance')

  // Acknowledge from the entry: the confirmation names exactly the tasks it will merge.
  const ack = shown.getByTestId('entry-ack')
  await expect(ack.getByTestId('ack-targets')).toContainText('hero')
  await ack.getByTestId('ack-button').click()
  await expect(ack.getByTestId('ack-confirm')).toContainText('hero')
  await ack.getByTestId('ack-confirm-button-press').click()
  await expect(shown.getByTestId('ack-done')).toContainText('hero')
  await expect.poll(() => s.task('hero').status).toBe('merged')
  hop.done('acknowledged from the entry: merged')
  expect(
    await page.evaluate(() => (window as unknown as { journeyWithoutReload?: boolean }).journeyWithoutReload),
  ).toBe(true)
})
