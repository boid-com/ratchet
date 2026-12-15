/**
 * Journey I3.6 — safety (WP I3; PRJ-3, PRODUCT §7): a project with something on every page (accepted work,
 * an open question, a ready task) added observe-only shows no action anywhere a user can go, and the server
 * issues no command for it: none queued, an action asked for directly is refused, no Ratchet process ran.
 */
import { ACTION_NAMES } from '../../packages/shared/src/index.ts'
import { pidsNaming } from '../../tools/sandbox/isolation.ts'
import { addProject, expect, shoot, test, WRITE_HEADERS } from '../support/fixtures.ts'

/** Words of every action the catalogue offers as a button somewhere (PRODUCT NOW-2, NOW-12, WRK, TSK, REV). */
const ACTION_WORDS =
  /^(pause|resume|stop the run|restart|answer|answer and retry|withdraw|retry|acknowledge|add a task|hold|release|drop)/i

test('I3.6 safety: an observe-only project shows no action on any page and the server runs no command @slow', async ({
  page,
  ui,
  sandbox,
  request,
}) => {
  const s = await sandbox({ worker: 'solve' })
  await s.addTask('add')
  await s.tickToEnd()
  await s.addTask('mul', { worker: 'blocked-report' })
  await s.tickToEnd()
  await s.addTask('sum')
  expect(s.task('add').status).toBe('accepted')
  expect(s.task('mul').status).toBe('blocked')
  expect(s.escalations().some((q) => q.status === 'open')).toBe(true)
  const journalBefore = s.journal().length

  const id = await addProject(request, ui, { repo: s.repo, mode: 'observe' })
  const pages = [
    'now',
    'work',
    'agents',
    'review',
    'steer',
    'activity',
    'settings',
    'tasks/add',
    'tasks/mul',
    'tasks/sum',
  ]
  for (const where of pages) {
    await page.goto(`${ui.url}/p/${id}/${where}`)
    await expect(page.getByTestId('observe-tag')).toBeVisible()
    await expect(page.locator('main')).toBeVisible()
    await page.waitForLoadState('networkidle')
    await expect(page.locator('[data-testid$="-press"]'), `a command button on ${where}`).toHaveCount(0)
    const buttons = await page.getByRole('button').allInnerTexts()
    expect(
      buttons.filter((text) => ACTION_WORDS.test(text.trim())),
      `action buttons on ${where}`,
    ).toEqual([])
  }
  await page.goto(`${ui.url}/p/${id}/now`)
  await expect(page.getByTestId('needs-you')).toBeVisible()
  await shoot(page, 'journeys', 'safety-observe-now')

  // Nothing was queued; an action asked for directly is refused; Ratchet ran nothing and wrote nothing.
  const commands = (await (await request.get(`${ui.url}/api/projects/${id}/commands`)).json()) as {
    commands: unknown[]
  }
  expect(commands.commands).toEqual([])
  for (const action of ACTION_NAMES) {
    const refused = await request.post(`${ui.url}/api/projects/${id}/commands`, {
      headers: WRITE_HEADERS,
      data: { action, params: {} },
    })
    expect(refused.status(), action).toBe(403)
    expect(await refused.json(), action).toMatchObject({ error: { code: 'observe_only' } })
  }
  expect(pidsNaming(s.stateDir)).toEqual([])
  expect(s.journal()).toHaveLength(journalBefore)
})
