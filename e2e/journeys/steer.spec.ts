/**
 * Journey I3.4 — steer (WP I3; WRK-4, CORE task priority), on the real server with a sandbox: two tasks
 * re-ordered on the board by dragging → one command → the next cycle runs the moved task first. Then
 * telling a task something from its page (guidance; lane G's C7) → the next brief, the thread, the timeline.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { addProject, expect, shoot, test } from '../support/fixtures.ts'
import { hops } from './hops.ts'

const ready = (page: Page) => page.locator('[data-testid="board-lane"][data-column="ready"] [data-testid="task-card"]')
const card = (page: Page, id: string) =>
  page.locator(`[data-testid="board-lane"][data-column="ready"] [data-task="${id}"]`)

test('I3.4 steer: a task dragged to the top of the board runs in the next cycle before the others @slow', async ({
  page,
  ui,
  sandbox,
  request,
}) => {
  const s = await sandbox({ worker: 'solve' })
  await s.addTask('slugify')
  await s.addTask('add')
  const id = await addProject(request, ui, { repo: s.repo, mode: 'operate' })
  const hop = hops('steer')

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${ui.url}/p/${id}/work?view=board`)
  const order = () => ready(page).evaluateAll((cards) => cards.map((c) => (c as HTMLElement).dataset.task))
  await expect.poll(order).toEqual(['slugify', 'add'])
  await expect(card(page, 'add').getByTestId('move-up')).toBeVisible()
  hop.done('the board in run order')

  const from = await card(page, 'add').boundingBox()
  const to = await card(page, 'slugify').boundingBox()
  if (!from || !to) throw new Error('the cards are not on screen')
  await page.mouse.move(from.x + 40, from.y + 12)
  await page.mouse.down()
  for (let i = 1; i <= 8; i++) await page.mouse.move(from.x + 40, from.y + 12 + ((to.y + 4 - from.y - 12) * i) / 8)
  await page.mouse.up()
  await page.getByTestId('reorder-strip').getByTestId('reorder-confirm-press').click()
  await expect(page.getByTestId('reorder-done')).toContainText('add now runs before slugify')
  hop.done('dragged and confirmed: one command')
  await shoot(page, 'journeys', 'steer-board')

  // Ratchet follows the new order: the next cycle's tries start with add's, then slugify's.
  await s.tickToEnd()
  const starts = s
    .journal()
    .filter((e) => e.type === 'attempt.start')
    .map((e) => e.taskId)
  expect(starts[0]).toBe('add')
  expect(starts.indexOf('slugify') === -1 || starts.indexOf('slugify') > 0).toBe(true)
  hop.done('the next cycle ran add first')
  await shoot(page, 'journeys', 'steer-after')
})

// "Tell a task something → it appears in the next brief and in the task's timeline" (TSK-7, GDN-1…3; lane G, C7).
// The journal records a guidance message's size, not its text: the text shows in the task's guidance thread, and
// the timeline shows each step of its life.
test('I3.4 guidance from the task page: a message reaches the next brief; the thread and the timeline follow it', async ({
  page,
  ui,
  sandbox,
  request,
}) => {
  const s = await sandbox({ worker: 'solve' })
  await s.addTask('add')
  const id = await addProject(request, ui, { repo: s.repo, mode: 'operate' })
  const hop = hops('guidance')
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${ui.url}/p/${id}/tasks/add`)
  await expect(page.getByTestId('task-page')).toBeVisible()
  await expect(page.getByTestId('guidance-where')).toContainText('It goes into the brief of the next try (try 1).')
  hop.done('the task page says where a message goes')

  const text = 'Use the existing helper in src/math.mjs.'
  await page.getByTestId('guidance-text').fill(text)
  await expect(page.getByTestId('guidance-send')).toBeEnabled()
  await page.getByTestId('guidance-send').click()
  const message = page.getByTestId('guidance-message').filter({ hasText: text })
  await expect(message.getByTestId('guidance-life')).toContainText('Waiting for the next try’s brief', {
    timeout: 30_000,
  })
  hop.done('sent: one command, waiting for the brief')

  await s.tickToEnd()
  const brief = readFileSync(join(s.stateDir, 'evidence', 'add', '1', 'brief.md'), 'utf8')
  expect(brief).toContain(text)
  await expect(message.getByTestId('guidance-life')).toContainText('In the brief of try 1', { timeout: 30_000 })
  const timeline = page.getByTestId('task-timeline')
  const toggle = timeline.getByRole('button', { name: /What happened to this task/ })
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click()
  await expect(timeline.getByTestId('timeline-item').filter({ hasText: 'Guidance sent for the next try' })).toHaveCount(
    1,
  )
  await expect(
    timeline.getByTestId('timeline-item').filter({ hasText: 'Guidance placed in the brief of try 1' }),
  ).toHaveCount(1)
  hop.done('in the brief of try 1, in the thread and on the timeline')
  await shoot(page, 'journeys', 'steer-guidance')
})
