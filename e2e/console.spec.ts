/**
 * The operator console end to end (WP G3/G4 = D8/B8; PRODUCT GDN-6): the built client against the real
 * server, whose console runs a scripted `claude` (`packages/server/test/helpers/fake-claude.mjs`, the same
 * stream-json and MCP exchange as Claude Code) on a sandbox driven by the vendored Ratchet.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import AxeBuilder from '@axe-core/playwright'
import { addProject, expect, shoot, test } from './support/fixtures.ts'
import { REPO_ROOT, startUiServer, type UiServer } from './support/server.ts'

const FAKE_CLAUDE = join(REPO_ROOT, 'packages', 'server', 'test', 'helpers', 'fake-claude.mjs')

test('B8.1 a conversation streams replies; a proposal is a card with the exact command; Confirm runs it, Dismiss does not', async ({
  page,
  sandbox,
  request,
}) => {
  const ui: UiServer = await startUiServer({ env: { RATCHET_UI_CLAUDE: FAKE_CLAUDE } })
  try {
    const s = await sandbox()
    const id = await addProject(request, ui, { repo: s.repo, mode: 'operate' })
    await page.goto(`${ui.url}/p/${id}/steer?tab=console`)
    // No conversation yet: the Ask form is the new one, with no button that would switch to it.
    await expect(page.getByTestId('console-first')).toBeVisible()
    await expect(page.getByTestId('console-new')).toHaveCount(0)
    await page.getByTestId('console-first').fill('What is running right now?')
    await page.getByTestId('console-start-send').click()
    const messages = page.getByTestId('console-messages')
    await expect(page.getByTestId('console-new')).toBeVisible()
    await expect(messages.locator('[data-kind="assistant"]')).toContainText('The run is idle; 0 agents are working.')
    await expect(messages.locator('[data-kind="read"]')).toContainText('Looked at the project as it is now')

    await page.getByTestId('console-text').fill('Please pause the run.')
    await page.getByTestId('console-send').click()
    const card = page.getByTestId('proposal')
    await expect(card).toContainText('nothing new starts until you resume')
    await card.locator('summary').click()
    await expect(page.getByTestId('proposal-command')).toHaveText('ratchet pause')
    expect(existsSync(join(s.stateDir, 'PAUSE'))).toBe(false)
    await shoot(page, 'console', 'proposal')

    await page.getByTestId('proposal-confirm').click()
    await expect(page.getByTestId('proposal-outcome')).toContainText('Confirmed by owner, in this interface')
    await expect(page.getByTestId('proposal-outcome')).toContainText('Done')
    expect(existsSync(join(s.stateDir, 'PAUSE'))).toBe(true)
    expect(s.journal().find((e) => e.type === 'human.action' && e.action === 'pause')).toMatchObject({ by: 'ui:owner' })

    // A second proposal, dismissed: nothing runs.
    await page.getByTestId('console-text').fill('pause again')
    await page.getByTestId('console-send').click()
    await expect(card.nth(1)).toBeVisible()
    await page.getByTestId('proposal-dismiss').click()
    await expect(page.getByTestId('proposal-outcome').nth(1)).toContainText(
      'Dismissed by owner, in this interface; nothing ran.',
    )
    expect(s.journal().filter((e) => e.type === 'human.action' && e.action === 'pause')).toHaveLength(1)
    await shoot(page, 'console', 'decided')

    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze()
    expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`)).toEqual([])
  } finally {
    await ui.close()
  }
})

test('B8.2 observe-only: the console explains but shows no actionable card', async ({ page, sandbox, request }) => {
  const ui: UiServer = await startUiServer({ env: { RATCHET_UI_CLAUDE: FAKE_CLAUDE } })
  try {
    const s = await sandbox()
    const id = await addProject(request, ui, { repo: s.repo, mode: 'observe' })
    await page.goto(`${ui.url}/p/${id}/steer?tab=console`)
    await expect(page.getByTestId('console-start')).toContainText('it can explain but not propose actions')
    await page.getByTestId('console-first').fill('pause please')
    await page.getByTestId('console-start-send').click()
    await expect(page.getByTestId('console-messages').locator('[data-kind="assistant"]')).toContainText('observed only')
    await expect(page.getByTestId('proposal')).toHaveCount(0)
    await shoot(page, 'console', 'observe-only')
  } finally {
    await ui.close()
  }
})
