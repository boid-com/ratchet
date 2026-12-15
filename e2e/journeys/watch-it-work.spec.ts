/**
 * Journey I3.2 — watch it work (WP I3), on the real server with a sandbox and a paced scripted worker:
 * a try starts → Right now shows it → its task page follows the live conversation → the try ends → the
 * ladder, the Now page and the work map show the outcome, all without a reload. Prints each latency.
 */
import { addProject, expect, latency, shoot, test } from '../support/fixtures.ts'
import { hops } from './hops.ts'

test('I3.2 watch it work: a try starts → Right now → its live conversation → it ends → Now and the map, no reload @slow', async ({
  page,
  ui,
  sandbox,
  request,
}) => {
  // 100 steps 300 ms apart: the try runs about 30 s, long enough to watch on a loaded machine.
  const s = await sandbox({ worker: 'solve-slowly', stepMs: 300 })
  await s.addTask('add', { steps: 100 })
  const id = await addProject(request, ui, { repo: s.repo, mode: 'operate' })
  const hop = hops('watch it work')

  await page.goto(`${ui.url}/p/${id}/now`)
  await expect(page.getByTestId('link-state')).toHaveText('Live')
  // Set once: still there at the end means the page was never reloaded.
  await page.evaluate(() => Object.assign(window, { journeyWithoutReload: true }))

  const tick = s.tick()
  const start = await s.until((j) => j.find((e) => e.type === 'attempt.start' && e.taskId === 'add'))
  const lane = page.getByTestId('right-now').locator('[data-kind="worker"]')
  await expect(lane).toBeVisible()
  latency(Date.parse(start.ts), Date.now(), 2000, 'I3.2 a try started → its lane in Right now')
  // NOW-4: the lane lists the worker's latest steps while it works.
  await expect(lane.locator('li, [role="listitem"]').first()).toBeVisible()
  hop.done("the lane shows the worker's latest steps")
  await shoot(page, 'journeys', 'watch-right-now')

  // One click from the lane: the task page opens on the try's live conversation, and it grows.
  await lane.getByRole('link', { name: 'Implement add' }).click()
  await expect(page.getByRole('tab', { name: 'Conversation (live)' })).toHaveAttribute('aria-selected', 'true')
  const rows = page.getByTestId('transcript-row')
  await expect(rows.first()).toBeVisible()
  hop.done('the lane → the live conversation')
  const before = (await rows.allTextContents()).join('|')
  await expect
    .poll(async () => {
      const now = await rows.allTextContents()
      return now.length > 0 && now.join('|') !== before
    })
    .toBe(true)
  hop.done('a new step in the conversation while the worker runs')
  await shoot(page, 'journeys', 'watch-conversation')

  // The try ends: the ladder says how, then Now and the map agree, still without a reload.
  await tick.done
  hop.done('the worker runs to the end of its try')
  const ended = Date.now()
  await expect(page.getByTestId('try-row').first()).toContainText(/done: it passed every check/i)
  latency(ended, Date.now(), 2000, 'I3.2 the try ended → its outcome on the ladder')
  await page.getByTestId('nav-now').click()
  await expect(page.getByTestId('statement-use')).toContainText('Implement add')
  await page.getByTestId('nav-work').click()
  await expect(page.getByTestId('work-list')).toBeVisible()
  await page.getByRole('tab', { name: 'Map' }).click()
  await expect(page.locator('[data-node="task:add"]')).toHaveAttribute('data-state', 'accepted')
  hop.done('the outcome → Now and the map')
  await shoot(page, 'journeys', 'watch-map-after')
  expect(
    await page.evaluate(() => (window as unknown as { journeyWithoutReload?: boolean }).journeyWithoutReload),
  ).toBe(true)
})
