import AxeBuilder from '@axe-core/playwright'
import { addProject, expect, shoot, test, WRITE_HEADERS } from './support/fixtures.ts'

/**
 * History mode in the browser (PRODUCT REV-8; lane F, taking lane E's E7): every page of the project set to
 * an earlier moment from the server's history store, the shell saying it is the past, and "Return to now".
 * Runs on the product server (lane Q's harness) and a sandbox driven by the vendored Ratchet.
 */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** "Since you last looked" records looks from an automated browser only when the test asks (ruling 04:55). */
async function recordLooks(page: import('@playwright/test').Page): Promise<void> {
  await page.addInitScript(() => {
    ;(window as { __ratchetUiRecordLooks?: boolean }).__ratchetUiRecordLooks = true
  })
}

/** The board as it is shown: each task with its state. */
async function boardOf(page: import('@playwright/test').Page): Promise<string[]> {
  const cards = await page
    .getByTestId('task-card')
    .evaluateAll((items) => items.map((item) => `${item.getAttribute('data-task')}:${item.getAttribute('data-state')}`))
  return cards.sort()
}

test('E7.1/E7.2 a page set to a past moment shows what it showed then; Return to now goes live again', async ({
  page,
  ui,
  sandbox,
  request,
}) => {
  const s = await sandbox({ config: { tick: { maxAttempts: 1 } } })
  await s.addTask('add')
  await s.addTask('mul', { worker: 'fail-then-solve' })
  const id = await addProject(request, ui, { repo: s.repo, mode: 'operate' })

  // The past moment: nothing finished, `mul` not tried. Record what the live pages show then.
  await page.goto(`${ui.url}/p/${id}/now`)
  await expect(page.getByTestId('link-state')).toHaveText('Live')
  await expect(page.getByTestId('statement-use')).toContainText('Nothing is finished yet')
  await expect(page.getByTestId('run-controls')).toBeVisible()
  const thenUse = (await page.getByTestId('statement-use').textContent()) ?? ''
  const thenNeeds = (await page.getByTestId('statement-needs').textContent()) ?? ''
  await page.goto(`${ui.url}/p/${id}/work?view=board`)
  await expect(page.getByTestId('task-card')).toHaveCount(2)
  const thenBoard = await boardOf(page)
  await page.goto(`${ui.url}/p/${id}/now`)
  await expect(page.getByTestId('statement-use')).toContainText('Nothing is finished yet')
  // History is written within a second of a change; the moment is taken once the run has been quiet.
  await sleep(1500)
  const moment = new Date().toISOString()
  await sleep(50)

  // The run moves on: `add` is accepted, `mul` fails its first try.
  await s.tickToEnd()
  await s.tickToEnd()
  await expect(page.getByTestId('statement-use')).not.toContainText('Nothing is finished yet')

  // The Now page at that moment shows what it showed then, says it is the past, and offers no action.
  await page.goto(`${ui.url}/p/${id}/now?at=${encodeURIComponent(moment)}`)
  await expect(page.getByTestId('history-banner')).toContainText('Showing the project as it was at')
  await expect(page.getByTestId('topbar')).toHaveClass(/history/)
  await expect(page.getByTestId('statement-use')).toHaveText(thenUse)
  await expect(page.getByTestId('statement-needs')).toHaveText(thenNeeds)
  await expect(page.getByTestId('run-controls')).toHaveCount(0)
  await shoot(page, 'history', 'now-in-the-past')

  // The task page at that moment: `mul` had not been tried; today it has.
  await page.goto(`${ui.url}/p/${id}/tasks/mul?at=${encodeURIComponent(moment)}`)
  await expect(page.getByTestId('task-no-tries')).toBeVisible()
  await expect(page.getByTestId('history-banner')).toBeVisible()
  await page.goto(`${ui.url}/p/${id}/tasks/mul`)
  await expect(page.getByTestId('try-row')).toHaveCount(1)

  // The board at that moment: every task in the column it was in then (today `add` is done).
  await page.goto(`${ui.url}/p/${id}/work?view=board&at=${encodeURIComponent(moment)}`)
  await expect(page.getByTestId('task-card')).toHaveCount(2)
  expect(await boardOf(page)).toEqual(thenBoard)
  // ...and offers no action in the past: no Add a task, no selection, a task's panel without buttons.
  await expect(page.getByTestId('task-add')).toHaveCount(0)
  await expect(page.getByTestId('task-select')).toHaveCount(0)
  await page.locator('[data-testid="task-card"][data-task="mul"]').getByTestId('task-open').click()
  const pastPanel = page.getByTestId('task-panel')
  await expect(pastPanel).toBeVisible()
  await expect(pastPanel.getByTestId('task-edit')).toHaveCount(0)
  await expect(pastPanel.getByTestId('task-action')).toHaveCount(0)
  // The map at that moment too: `add` was waiting to start then; today it is finished.
  await page.getByRole('tab', { name: 'Map' }).click()
  const addOnMap = page.locator('[data-testid="map-node"][data-node="task:add"]')
  await expect(addOnMap).toHaveAttribute('data-state', 'ready')
  await expect(page.getByTestId('work-page')).toContainText('2 tasks')
  await shoot(page, 'history', 'map-in-the-past')
  await page.goto(`${ui.url}/p/${id}/work?view=board`)
  await expect(page.locator('[data-task="add"]')).not.toHaveAttribute('data-state', 'ready')
  expect(await boardOf(page)).not.toEqual(thenBoard)
  // In the present the same board acts.
  await expect(page.getByTestId('task-add')).toBeVisible()
  await page.locator('[data-testid="task-card"][data-task="mul"]').getByTestId('task-open').click()
  await expect(page.getByTestId('task-panel').getByTestId('task-edit')).toBeVisible()
  await page.getByRole('tab', { name: 'Map' }).click()
  await expect(addOnMap).toHaveAttribute('data-state', 'accepted')

  // The Agents page and Review at that moment: no run had started and nothing was finished; today both.
  await page.goto(`${ui.url}/p/${id}/agents?at=${encodeURIComponent(moment)}`)
  await expect(page.getByTestId('agents-page')).toBeVisible()
  await expect(page.getByTestId('agents-run')).toHaveCount(0)
  await expect(page.getByTestId('usage-panel')).toHaveCount(0)
  await page.goto(`${ui.url}/p/${id}/agents`)
  await expect(page.getByTestId('agents-count')).toContainText(/of [1-9][0-9]* runs/)
  // A run's own page at that moment: the run had not started then; today its conversation is there.
  const runList = (await (await request.get(`${ui.url}/api/projects/${id}/runs`)).json()) as {
    runs: { id: string; taskId: string | null; role: string }[]
  }
  const addRun = runList.runs.find((entry) => entry.taskId === 'add' && entry.role === 'worker')?.id ?? ''
  expect(addRun).not.toBe('')
  await page.goto(`${ui.url}/p/${id}/runs/${encodeURIComponent(addRun)}?at=${encodeURIComponent(moment)}`)
  await expect(page.getByTestId('transcript-not-yet')).toBeVisible()
  await page.goto(`${ui.url}/p/${id}/runs/${encodeURIComponent(addRun)}`)
  await expect(page.getByTestId('transcript')).toBeVisible()
  await expect(page.getByTestId('transcript-not-yet')).toHaveCount(0)
  await page.goto(`${ui.url}/p/${id}/review?at=${encodeURIComponent(moment)}`)
  await expect(page.getByTestId('review-page')).toContainText('Nothing finished at this moment')
  await page.goto(`${ui.url}/p/${id}/review`)
  await expect(page.getByTestId('review-entry')).toBeVisible()

  // The event feed at that moment ends there: no try had started; today one has.
  await page.goto(`${ui.url}/p/${id}/activity?at=${encodeURIComponent(moment)}`)
  await expect(page.getByTestId('history-banner')).toBeVisible()
  const feed = page.getByTestId('activity-page')
  await expect(feed).toContainText('task.created')
  await expect(feed).not.toContainText('attempt.start')
  await page.goto(`${ui.url}/p/${id}/activity`)
  await expect(feed).toContainText('attempt.start')

  // Return to now, from a past page.
  await page.goto(`${ui.url}/p/${id}/now?at=${encodeURIComponent(moment)}`)
  await page.getByTestId('history-banner').getByRole('link', { name: 'Return to now' }).click()
  await expect(page.getByTestId('history-banner')).toHaveCount(0)
  await expect(page).toHaveURL(new RegExp(`/p/${id}/now$`))
  await expect(page.getByTestId('statement-use')).not.toContainText('Nothing is finished yet')
  await expect(page.getByTestId('run-controls')).toBeVisible()
})

test('a moment before the server saw the project says where history starts', async ({ page, ui, sandbox, request }) => {
  const s = await sandbox()
  await s.addTask('add')
  const id = await addProject(request, ui, { repo: s.repo })
  await page.goto(`${ui.url}/p/${id}/now?at=2020-01-01T00:00:00Z`)
  await expect(page.getByTestId('history-banner')).toBeVisible()
  const before = page.getByTestId('before-history')
  await expect(before).toContainText(/This server's history of the project starts (at|yesterday|on) /)
  await shoot(page, 'history', 'before-history-starts')
  await before.getByRole('link', { name: 'Return to now' }).click()
  await expect(page.getByTestId('statement-use')).toBeVisible()
  // The work map says the same.
  await page.goto(`${ui.url}/p/${id}/work?view=map&at=2020-01-01T00:00:00Z`)
  await expect(page.getByTestId('map-before-history')).toContainText(
    /This server's history of the project starts (at|yesterday|on) /,
  )
  // And so do the board and the list (lane E): never "keeps listening" about a moment that has gone.
  await page.goto(`${ui.url}/p/${id}/work?view=board&at=2020-01-01T00:00:00Z`)
  await expect(page.getByTestId('tasks-before-history')).toContainText(
    /This server's history of the project starts (at|yesterday|on) /,
  )
  await expect(page.getByText('The page keeps listening')).toHaveCount(0)
})

test('E7.3 on return, "since you last looked" lists what was finished, asked and done; Got it clears it', async ({
  page,
  ui,
  sandbox,
  request,
}) => {
  const s = await sandbox({ config: { tick: { maxAttempts: 2 } } })
  await s.addTask('add')
  await s.addTask('slugify', { worker: 'blocked-report' })
  const id = await addProject(request, ui, { repo: s.repo })
  const lastLook = `${ui.url}/api/projects/${id}/summary/last-look`
  await recordLooks(page)
  // The user looked now, then went away while the run went on and someone paused and resumed it.
  const looked = await request.put(lastLook, { headers: WRITE_HEADERS, data: {} })
  expect(looked.ok()).toBe(true)
  await sleep(20)
  await s.tickToEnd()
  s.ratchet(['pause'])
  s.ratchet(['resume'])
  // The server mirrors the journal within a second of each event.
  await expect
    .poll(
      async () =>
        ((await (await request.get(lastLook)).json()) as { summary: { counts: { operatorActions: number } } }).summary
          .counts.operatorActions,
    )
    .toBe(2)

  await page.goto(`${ui.url}/p/${id}/now`)
  const panel = page.getByTestId('since-last-look')
  await expect(panel).toBeVisible()
  await expect(panel.getByTestId('since-accepted')).toContainText('1 task finished')
  await expect(panel.getByTestId('since-failed')).toContainText('1 try did not work out')
  await expect(panel.getByTestId('since-asked')).toContainText('1 question was raised')
  await expect(panel.getByTestId('since-operator')).toContainText('paused the run')
  await expect(panel.getByTestId('since-operator')).toContainText('resumed the run')
  await shoot(page, 'history', 'since-you-last-looked')
  for (const theme of ['dark', 'light']) {
    await page.evaluate((t) => {
      document.documentElement.dataset.theme = t
    }, theme)
    const axe = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .include('[data-testid="since-last-look"]')
      .analyze()
    expect(axe.violations.map((v) => `${theme}: ${v.id} (${v.nodes[0]?.target.join(' ')})`)).toEqual([])
  }

  await panel.getByTestId('since-got-it').click()
  await expect(panel).toHaveCount(0)
  await expect
    .poll(
      async () =>
        ((await (await request.get(lastLook)).json()) as { summary: { counts: { accepted: number } } }).summary.counts
          .accepted,
    )
    .toBe(0)
  await page.reload()
  await expect(page.getByTestId('statement-use')).toBeVisible()
  await expect(page.getByTestId('since-last-look')).toHaveCount(0)
})

test('REV-8 the Look back control on Activity opens the project at the chosen moment', async ({
  page,
  ui,
  sandbox,
  request,
}) => {
  const s = await sandbox()
  await s.addTask('add')
  const id = await addProject(request, ui, { repo: s.repo })
  await page.goto(`${ui.url}/p/${id}/activity`)
  const scrubber = page.getByTestId('history-scrubber')
  await expect(scrubber).toContainText('History of this project starts now')
  // Some seconds of history later, the slider reaches back to where it starts.
  await sleep(6000)
  await page.reload()
  const range = scrubber.getByTestId('history-range')
  await expect(range).toBeVisible()
  // The keyboard moves it too.
  await expect(scrubber.getByTestId('history-moment')).toContainText('now')
  await range.focus()
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowLeft')
  await expect(scrubber.getByTestId('history-moment')).toContainText(' ago')
  await range.fill('0')
  await expect(scrubber.getByTestId('history-moment')).toContainText(' ago')
  await shoot(page, 'history', 'look-back')
  await scrubber.getByTestId('history-go').click()
  await expect(page).toHaveURL(/\/now\?at=/)
  await expect(page.getByTestId('history-banner')).toBeVisible()
  await expect(page.getByTestId('statement-use')).toContainText('Nothing is finished yet')
})

test('REV-8 in the past the moment can be changed: the history bar leads to Look back, which reaches to now', async ({
  page,
  ui,
  sandbox,
  request,
}) => {
  const s = await sandbox()
  await s.addTask('add')
  const id = await addProject(request, ui, { repo: s.repo })
  // Some seconds of history, then a moment near its start.
  await sleep(6000)
  const info = (await (await request.get(`${ui.url}/api/projects/${id}/history`)).json()) as { startsAt: string }
  const first = new Date(Date.parse(info.startsAt) + 1000).toISOString()
  await page.goto(`${ui.url}/p/${id}/now?at=${encodeURIComponent(first)}`)
  await expect(page.getByTestId('statement-use')).toBeVisible()
  await shoot(page, 'history', 'past-bar')
  await page.getByTestId('history-banner').getByTestId('history-change-moment').click()
  await expect(page).toHaveURL(new RegExp(`/p/${id}/activity\\?at=`))
  const scrubber = page.getByTestId('history-scrubber')
  await expect(scrubber.getByTestId('history-moment')).toContainText(' ago')
  await shoot(page, 'history', 'change-moment')
  // The slider reaches to the real present, not only to the moment shown: a moment between them is a later past,
  // and the far end is the present itself.
  const range = scrubber.getByTestId('history-range')
  const max = Number((await range.getAttribute('max')) ?? '0')
  await range.fill(String(Math.max(0, max - 2)))
  await scrubber.getByTestId('history-go').click()
  await expect(page).toHaveURL(/\/now\?at=/)
  const chosen = new URL(page.url()).searchParams.get('at') ?? ''
  expect(Date.parse(chosen)).toBeGreaterThan(Date.parse(first))
  await expect(page.getByTestId('history-banner')).toBeVisible()
  await page.getByTestId('history-banner').getByTestId('history-change-moment').click()
  await expect(scrubber.getByTestId('history-moment')).toContainText(' ago')
  // To the far end as a person gets there, in one step (the End key): the far end moves on with the clock every
  // second, so reading `max` and then filling it in could land a step short of it (the flake of 19 Nov).
  await range.press('End')
  await expect(scrubber.getByTestId('history-go')).toHaveText('View the project now')
  await scrubber.getByTestId('history-go').click()
  await expect(page).toHaveURL(new RegExp(`/p/${id}/now$`))
  await expect(page.getByTestId('history-banner')).toHaveCount(0)
})

test('REV-9 a tab left open shows the night when it is looked at again; it stays until Got it, whatever the owner does meanwhile (F-FU2)', async ({
  page,
  ui,
  sandbox,
  request,
}) => {
  const s = await sandbox()
  await s.addTask('add')
  const id = await addProject(request, ui, { repo: s.repo })
  const lastLook = `${ui.url}/api/projects/${id}/summary/last-look`
  const lookedAt = async () => ((await (await request.get(lastLook)).json()) as { at: string | null }).at
  await recordLooks(page)
  const puts: string[] = []
  page.on('request', (sent) => {
    if (sent.method() === 'PUT' && sent.url().endsWith('/summary/last-look')) puts.push(sent.url())
  })
  const visibility = (state: 'hidden' | 'visible') =>
    page.evaluate((value) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value })
      document.dispatchEvent(new Event('visibilitychange'))
    }, state)
  // A first visit starts counting; nothing has happened yet, so nothing is shown.
  await page.goto(`${ui.url}/p/${id}/now`)
  await expect.poll(lookedAt).not.toBeNull()
  const first = (await lookedAt()) as string
  expect(puts).toHaveLength(1)
  await expect(page.getByTestId('since-last-look')).toHaveCount(0)

  // The tab stays open but hidden while the run goes on.
  await visibility('hidden')
  await sleep(20)
  await s.tickToEnd()

  // Looked at again: the page asks anew and shows what happened.
  await visibility('visible')
  const panel = page.getByTestId('since-last-look')
  await expect(panel.getByTestId('since-accepted')).toContainText('1 task finished')
  await expect(panel).toContainText('This stays until you say Got it.')

  // Switching tabs, going to another page, coming back and reloading record nothing: the summary waits.
  await visibility('hidden')
  await visibility('visible')
  await expect(panel.getByTestId('since-accepted')).toContainText('1 task finished')
  await page.goto(`${ui.url}/p/${id}/activity`)
  await expect(page.getByTestId('activity-page')).toBeVisible()
  await page.goto(`${ui.url}/p/${id}/now`)
  await expect(panel.getByTestId('since-accepted')).toContainText('1 task finished')
  await page.reload()
  await expect(panel.getByTestId('since-accepted')).toContainText('1 task finished')
  expect(puts).toHaveLength(1)
  expect(await lookedAt()).toBe(first)

  // Got it records the look; the next return has nothing new.
  await panel.getByTestId('since-got-it').click()
  await expect(panel).toHaveCount(0)
  await expect.poll(lookedAt).not.toBe(first)
  await page.reload()
  await expect(page.getByTestId('statement-use')).toBeVisible()
  await expect(page.getByTestId('since-last-look')).toHaveCount(0)
})

test('REV-9 an automated browser (a reviewer, a journey) records no look: only the owner looking counts', async ({
  page,
  ui,
  sandbox,
  request,
}) => {
  const s = await sandbox()
  await s.addTask('add')
  const id = await addProject(request, ui, { repo: s.repo })
  const lastLook = `${ui.url}/api/projects/${id}/summary/last-look`
  const puts: string[] = []
  page.on('request', (sent) => {
    if (sent.method() === 'PUT' && sent.url().endsWith('/summary/last-look')) puts.push(sent.url())
  })
  // A first visit (which records a look for a person), then leaving the page: the panel asked, and nothing
  // was recorded.
  const asked = page.waitForResponse((answer) => answer.url().endsWith('/summary/last-look'))
  await page.goto(`${ui.url}/p/${id}/now`)
  await asked
  await expect(page.getByTestId('statement-use')).toBeVisible()
  await page.goto(`${ui.url}/p/${id}/activity`)
  await expect(page.getByTestId('activity-page')).toBeVisible()
  expect(puts).toEqual([])
  expect(((await (await request.get(lastLook)).json()) as { at: string | null }).at).toBeNull()
})

test('REV-8 from a change on the Review timeline to the whole project as it was just after it', async ({
  page,
  ui,
  sandbox,
  request,
}) => {
  const s = await sandbox()
  await s.addTask('add')
  const id = await addProject(request, ui, { repo: s.repo })
  await s.tickToEnd()
  await page.goto(`${ui.url}/p/${id}/review`)
  const entry = page.getByTestId('review-entry')
  await expect(entry).toBeVisible()
  const then = entry.getByTestId('entry-then')
  await expect(then).toHaveText('the project then')
  await then.click()
  await expect(page).toHaveURL(/\/now\?at=/)
  await expect(page.getByTestId('history-banner')).toBeVisible()
  await expect(page.getByTestId('statement-use')).toContainText('add')
})

test('the history views pass axe WCAG 2 A and AA in both themes', async ({ page, ui, sandbox, request }) => {
  const s = await sandbox()
  await s.addTask('add')
  const id = await addProject(request, ui, { repo: s.repo })
  // Some seconds of history, so Look back offers its slider.
  await sleep(6000)
  const moment = new Date(Date.now() - 2000).toISOString()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const violations = async (where: string, scope: string) => {
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).include(scope).analyze()
    return results.violations.map(
      (v) => `${where}: ${v.id} (${v.nodes[0]?.target.join(' ')}) ${v.nodes[0]?.any[0]?.message ?? ''}`,
    )
  }
  const found: string[] = []
  for (const theme of ['dark', 'light']) {
    // Activity whole; on Now, the history bar (the rest of Now is lane B's, with its own axe test).
    const pages = [
      { url: `/p/${id}/activity`, ready: 'history-range', scope: 'body' },
      { url: `/p/${id}/activity?at=${encodeURIComponent(moment)}`, ready: 'history-range', scope: 'body' },
      {
        url: `/p/${id}/now?at=${encodeURIComponent(moment)}`,
        ready: 'statement-use',
        scope: '[data-testid="history-banner"]',
      },
    ]
    for (const { url, ready, scope } of pages) {
      await page.goto(`${ui.url}${url}`)
      await page.evaluate((t) => {
        document.documentElement.dataset.theme = t
      }, theme)
      await expect(page.getByTestId(ready)).toBeVisible()
      found.push(...(await violations(`${url} ${theme}`, scope)))
    }
  }
  expect(found).toEqual([])
})
