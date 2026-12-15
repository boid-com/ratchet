/**
 * Guidance to the planner and the manager (PRODUCT GDN-4; lane R's audit, medium): Steer → Planner and
 * manager. A message runs the role now through the queue and the vendored Ratchet (`plan --guidance`,
 * `manager --now --note`), and the thread names the plan or review it ran with, linked as that role's run.
 * Lane D's sandbox gives the project a scripted planner and manager that record the prompts they were given.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import AxeBuilder from '@axe-core/playwright'
import { createSandbox as createRoleSandbox } from '../packages/server/test/helpers/sandbox.ts'
import { addProject, expect, shoot, test } from './support/fixtures.ts'

const prompts = (dir: string, role: string) =>
  readFileSync(join(dir, `prompts-${role}.jsonl`), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { prompt: string })

test('GDN-4 a message to the planner runs a plan with it, one to the manager runs a review; each names its run', async ({
  page,
  ui,
  request,
}) => {
  test.setTimeout(120_000)
  const s = createRoleSandbox({ roles: true })
  try {
    const id = await addProject(request, ui, { repo: s.repo, mode: 'operate' })
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${ui.url}/p/${id}/steer?tab=roles`)

    await expect(page.getByTestId('roles-lead')).toContainText(
      'Sending a message runs that agent now and may incur model costs',
    )
    const planner = page.getByTestId('role-guidance-planner')
    await expect(planner.getByTestId('guidance-where')).toContainText('Sending runs the planner now')
    const plan = 'Build the first level before any polish.'
    await planner.getByTestId('guidance-text').fill(plan)
    await expect(planner.getByTestId('guidance-send')).toBeEnabled()
    await planner.getByTestId('guidance-send').click()
    const planned = planner.getByTestId('role-guidance-message').filter({ hasText: plan })
    await expect(planned.getByTestId('role-guidance-life')).toContainText(/The planner ran with it: plan \d+/, {
      timeout: 30_000,
    })
    await expect(planned.getByTestId('role-guidance-run')).toHaveAttribute('href', /\/runs\/plan\.\d+$/)
    expect(prompts(s.dir, 'planner').at(-1)?.prompt).toContain(
      `Operator guidance (a hypothesis, not a requirement change):\n${plan}`,
    )

    const manager = page.getByTestId('role-guidance-manager')
    const note = 'Look at why the jungle tasks keep failing.'
    await manager.getByTestId('guidance-text').fill(note)
    await expect(manager.getByTestId('guidance-send')).toBeEnabled()
    await manager.getByTestId('guidance-send').click()
    const reviewed = manager.getByTestId('role-guidance-message').filter({ hasText: note })
    await expect(reviewed.getByTestId('role-guidance-life')).toContainText(/The manager reviewed with it: review \d+/, {
      timeout: 30_000,
    })
    await expect(reviewed.getByTestId('role-guidance-run')).toHaveAttribute('href', /\/runs\/manager\.\d+$/)
    expect(prompts(s.dir, 'manager').at(-1)?.prompt).toContain(note)
    await shoot(page, 'guidance', 'roles')

    const axe = await new AxeBuilder({ page }).include('[data-testid="roles-tab"]').analyze()
    expect(axe.violations).toEqual([])
  } finally {
    s.dispose()
  }
})
