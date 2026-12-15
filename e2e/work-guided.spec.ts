/**
 * GDN-5 on the Work pages: a try the operator guided is marked wherever the Work pages list or count tries
 * (the board, the list, the map's card, try chip, tip and detail panel). On a sandbox driven by the vendored
 * Ratchet, with the scripted stand-in for Claude Code that reads a message at its next step (lane D).
 */
import type { Page } from '@playwright/test'
import { createSandbox as createWorkerSandbox } from '../packages/server/test/helpers/sandbox.ts'
import { addProject, expect, shoot, test } from './support/fixtures.ts'

const card = (page: Page, task: string) => page.locator(`[data-testid="task-card"][data-task="${task}"]`)
const row = (page: Page, task: string) =>
  page
    .getByTestId('work-table')
    .getByRole('row')
    .filter({ has: page.getByText(task, { exact: true }) })

test('GDN-5 a try the operator guided is marked on the board, in the list and on the map', async ({
  page,
  ui,
  request,
}) => {
  test.setTimeout(120_000)
  // The stand-in keeps working 20 s after it reads the message, so the running try can be seen marked.
  const s = createWorkerSandbox({ worker: 'claude', workerLingerSeconds: 20 })
  try {
    // The stand-in repeats one tool call while it waits; Ratchet's loop guard would stop it first.
    const loose = s.ratchet(['config', 'set', 'monitor.identicalCallKillAt', '0'])
    expect(loose.code, loose.stderr).toBe(0)
    const added = s.ratchet([
      'task',
      'add',
      '--id',
      'B',
      '--title',
      'Write B',
      '--goal',
      'make B',
      '--check',
      'sh test/check.sh B',
    ])
    expect(added.code, added.stderr).toBe(0)
    const id = await addProject(request, ui, { repo: s.repo, mode: 'operate' })
    const tick = s.tick()
    await page.setViewportSize({ width: 1440, height: 900 })

    // Not guided yet: try 1 runs, nothing marks it.
    await page.goto(`${ui.url}/p/${id}/work?view=board`)
    await expect(card(page, 'B')).toContainText('try 1 running', { timeout: 30_000 })
    await expect(card(page, 'B').getByTestId('task-guided')).toHaveCount(0)

    // The operator sends a message; the worker reads it at its next step.
    await page.goto(`${ui.url}/p/${id}/tasks/B`)
    await expect(page.getByTestId('guidance-where')).toContainText('The worker on try 1 reads it at its next step.', {
      timeout: 30_000,
    })
    await page.getByTestId('guidance-text').fill('Write the file in one go.')
    await page.getByTestId('guidance-send').click()
    await expect(page.getByTestId('guidance-message').getByTestId('guidance-life')).toContainText(
      'Read by the worker at a step of try 1',
      { timeout: 30_000 },
    )

    // While the try still runs, the board marks it at once (Ratchet records it only when the try ends).
    await page.goto(`${ui.url}/p/${id}/work?view=board`)
    const running = card(page, 'B').getByTestId('task-guided')
    await expect(running).toHaveText('guided', { timeout: 10_000 })
    await expect(running).toHaveAttribute('title', 'The operator guided try 1, running now.')
    await expect(card(page, 'B')).toContainText('try 1 running')
    await shoot(page, 'work-guided', 'board-running')
    // And the map's card, while it runs.
    await page.goto(`${ui.url}/p/${id}/work?view=map`)
    await expect(page.locator('[data-testid="map-node"][data-node="task:B"]')).toHaveAttribute(
      'aria-label',
      /The operator guided try 1, running now\./,
    )

    expect(await tick.done).toBe(0)

    // After the try: Ratchet's own record says it was guided; the board and the list say so.
    await page.goto(`${ui.url}/p/${id}/work?view=board`)
    await expect(card(page, 'B')).not.toContainText('running', { timeout: 30_000 })
    await expect(card(page, 'B').getByTestId('task-guided')).toHaveAttribute('title', 'The operator guided its try.')
    await shoot(page, 'work-guided', 'board')
    await page.goto(`${ui.url}/p/${id}/work?view=list`)
    await expect(row(page, 'B').getByTestId('row-guided')).toHaveText('guided')
    await shoot(page, 'work-guided', 'list')

    // The map: the card counts it, the tip says it, the try chip carries the mark, the panel says which.
    await page.goto(`${ui.url}/p/${id}/work?view=map`)
    const node = page.locator('[data-testid="map-node"][data-node="task:B"]')
    await expect(node).toBeVisible({ timeout: 30_000 })
    await expect(node).toHaveAttribute('aria-label', /The operator guided its try\./)
    await node.hover()
    await expect(page.getByTestId('map-tip')).toContainText('guided')
    await page.getByTestId('layer-tries').check()
    const chip = page.locator('[data-testid="map-node"][data-node="try:B/1"]')
    await expect(chip).toHaveAttribute('aria-label', /, guided$/)
    await expect(chip.getByTestId('try-guided')).toBeVisible()
    await node.click()
    await expect(page.getByTestId('node-summary').getByTestId('summary-guided')).toHaveText(
      'The operator guided its try.',
    )
    await shoot(page, 'work-guided', 'map')
  } finally {
    s.dispose()
  }
})
