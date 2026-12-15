/**
 * Journey I3.3 — answer (WP I3; NOW-2, NOW-7, ruling 23), on the real server with a sandbox: a worker
 * reports itself blocked and Ratchet opens a question → its card is on the Now page → "Answer and retry"
 * while another try holds the lock: the command waits behind that cycle, in view → the cycle ends and the
 * answer applies → the next cycle runs the task again. Prints each latency.
 */
import { addProject, expect, latency, shoot, test } from '../support/fixtures.ts'
import { hops } from './hops.ts'

test('I3.3 answer: a question → its card → "Answer and retry" waits behind the running cycle, applies, and the task runs again @slow', async ({
  page,
  ui,
  sandbox,
  request,
}) => {
  const s = await sandbox({ worker: 'solve-slowly', stepMs: 300 })
  await s.addTask('mul', { worker: 'blocked-report' })
  await s.tickToEnd()
  expect(s.task('mul').status).toBe('blocked')
  const question = s.escalations().find((q) => q.status === 'open' && q.taskId === 'mul')
  expect(question, 'Ratchet opened a question for the blocked task').toBeDefined()
  // The try that will hold the lock while the answer is given: 50 steps, about 15 s.
  await s.addTask('add', { steps: 50 })
  const id = await addProject(request, ui, { repo: s.repo, mode: 'operate' })
  const hop = hops('answer')

  await page.goto(`${ui.url}/p/${id}/now`)
  const card = page.locator(`[data-testid="question-${String(question?.id)}"]`)
  const technical = page.getByTestId('lane-technical').getByRole('button', { name: /Technical issues/ })
  if (await technical.isVisible()) await technical.click()
  await expect(card).toBeVisible()
  hop.done('the Now page → the question card')

  const tick = s.tick()
  await s.until((j) => j.find((e) => e.type === 'attempt.start' && e.taskId === 'add'))
  await card.getByTestId('answer-open').click()
  await card.getByTestId('answer-text').fill('The fixture is fixed now; try again.')
  await card.getByTestId('answer-retry-press').click()
  // Ratchet's lock is held by the running cycle: the answer waits, and says so where it was given.
  await expect(page.getByTestId('commands-waiting').locator('[data-testid^="command-"]').first()).toBeVisible()
  await expect(card.getByTestId('answer-retry-status')).toBeVisible()
  console.log(
    `I3.3 the answer, in place while the cycle runs: "${await card.getByTestId('answer-retry-status').textContent()}"`,
  )
  hop.done('pressed → shown waiting behind the cycle')
  await shoot(page, 'journeys', 'answer-waiting')

  await tick.done
  const freed = Date.now()
  await expect(card.getByTestId('question-handled')).toBeVisible()
  latency(freed, Date.now(), 2000, 'I3.3 the cycle ended → the answer applied on the card')
  expect(s.journal().filter((e) => e.type === 'human.action' && e.action === 'decide')).toHaveLength(1)
  await expect.poll(() => s.task('mul').status).toBe('ready')

  // The next cycle runs the task again.
  const again = s.tick()
  const retry = await s.until((j) => j.find((e) => e.type === 'attempt.start' && e.taskId === 'mul' && e.attempt === 2))
  expect(retry).toBeDefined()
  await again.done
  hop.done('the answer applied → the task ran again')
  await shoot(page, 'journeys', 'answer-after')
})
