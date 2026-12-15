/**
 * The Task page's actions (FU2 item 4): "Cancel this try" stops the running try through Ratchet's
 * `task cancel --attempt` (CORE-6), on a sandbox with a scripted worker, in operate mode.
 */
import { addProject, expect, shoot, test } from './support/fixtures.ts'

test('Cancel this try on the Task page stops the running try, which is not a failure @slow', async ({
  page,
  ui,
  sandbox,
  request,
}) => {
  test.setTimeout(120_000)
  // One try per cycle: the cancelled task does not start again before the test has looked.
  const s = await sandbox({ worker: 'solve-slowly', stepMs: 250, config: { tick: { maxAttempts: 1 } } })
  // 50 s of steps: the try is surely still running when the button is pressed.
  await s.addTask('add', { steps: 200 })
  const id = await addProject(request, ui, { repo: s.repo, mode: 'operate' })
  const tick = s.tick()
  await s.until((journal) => journal.find((event) => event.type === 'attempt.start'))
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${ui.url}/p/${id}/tasks/add`)

  const action = page.locator('[data-testid="task-action"][data-action="task.cancel"]')
  await expect(action).toContainText('Stops try 1 now')
  await shoot(page, 'task', 'actions-running')
  await action.getByRole('button', { name: 'Cancel this try' }).click()
  await expect(page.getByTestId('confirm-consequence')).toContainText('Stops try 1 of add now')
  await expect(page.getByTestId('confirm-button')).toBeDisabled()
  await page.getByTestId('task-cancel-reason').fill('Going the wrong way.')
  await page.getByTestId('confirm-button').click()

  // Ratchet stops the try; the cycle ends; the try is recorded as stopped, not failed.
  await tick.done
  const cancelled = s.journal().find((event) => event.type === 'attempt.end' && event.taskId === 'add')
  expect(cancelled?.outcome).not.toBe('fail')
  await expect(page.getByTestId('try-row').filter({ hasText: 'Try 1' })).toContainText(/interrupted|stopped/i, {
    timeout: 30_000,
  })
  await expect(action).toHaveCount(0)
  await shoot(page, 'task', 'actions-cancelled')

  // The task waits again: the page offers what the board offers for it, the board's edit form included.
  await expect(page.getByTestId('task-action')).toHaveCount(3)
  await page.getByTestId('task-edit').click()
  const form = page.getByRole('dialog', { name: 'Edit add' })
  await expect(form.getByTestId('field-title')).toHaveValue('Implement add')
  await shoot(page, 'task', 'actions-edit')
  await form.getByRole('button', { name: 'Cancel' }).click()
  await expect(form).toHaveCount(0)
})

test('Edit a future task from Now, then verify the change in the task and the queue', async ({
  page,
  ui,
  request,
  sandbox,
}) => {
  const s = await sandbox()
  await s.addTask('add')
  const id = await addProject(request, ui, { repo: s.repo, mode: 'operate' })
  await page.goto(`${ui.url}/p/${id}/now`)
  const row = page.getByTestId('next-add')
  await row.getByRole('button', { name: 'Edit Implement add' }).click()
  const form = page.getByRole('dialog', { name: 'Edit add' })
  await expect(form.getByTestId('field-title')).toHaveValue('Implement add')
  await form.getByTestId('field-title').fill('Add two numbers')
  await form.getByTestId('form-save').click()
  await expect(form.getByTestId('form-status')).toContainText(/done/i)
  expect(s.task('add').title).toBe('Add two numbers')
  await form.getByRole('button', { name: 'Close', exact: true }).last().click()
  await expect(form).toHaveCount(0)
  await expect(row).toContainText('Add two numbers')
  await row.getByRole('link', { name: 'Add two numbers' }).click()
  await expect(page.getByTestId('task-page')).toContainText('Add two numbers')
})
