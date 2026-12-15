/**
 * Guidance on the task page, end to end (WP C7; PRODUCT GDN-1…3, GDN-5, GDN-7): the built client against the
 * real server and lane D's guidance service, on sandboxes driven by the vendored Ratchet. A waiting task takes
 * a message into its next brief; a running Claude Code worker (lane D's scripted stand-in, which calls the
 * PostToolUse hook Ratchet registers) reads it at its next step, and its try is then marked as guided.
 */
import AxeBuilder from '@axe-core/playwright'
import type { Page } from '@playwright/test'
import { createSandbox as createWorkerSandbox } from '../packages/server/test/helpers/sandbox.ts'
import { addProject, expect, shoot, test, WRITE_HEADERS } from './support/fixtures.ts'

/** The text the composer has selected in its box. */
const selected = (page: Page) =>
  page
    .getByTestId('guidance-text')
    .evaluate((box: HTMLTextAreaElement) => box.value.slice(box.selectionStart, box.selectionEnd))

test('C7 a waiting task: where a message goes, refusals at their place, and its life into the brief of try 1', async ({
  page,
  ui,
  sandbox,
  request,
}) => {
  const s = await sandbox({ reviewer: 'approve' })
  await s.addTask('add')
  const id = await addProject(request, ui, { repo: s.repo, mode: 'operate' })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${ui.url}/p/${id}/tasks/add`)

  // C7.1: before anything is typed, the composer says where a message goes — and shows no problem yet.
  await expect(page.getByTestId('guidance-where')).toContainText('It goes into the brief of the next try (try 1).')
  await expect(page.getByTestId('guidance-checks')).toHaveCount(0)
  await expect(page.getByTestId('guidance-send')).toBeDisabled()

  // C7.2: what Ratchet would refuse is shown at its place, in text order; Send waits.
  const box = page.getByTestId('guidance-text')
  await box.fill(`Read the HeldOut checks, then look in ${s.repo}/src first.`)
  const items = page.getByTestId('guidance-checks').getByRole('listitem')
  await expect(items).toHaveCount(2)
  await expect(items.nth(0)).toHaveAttribute('data-level', 'refused')
  await expect(items.nth(0)).toContainText('Line 1, column 10: It contains the word "heldout".')
  await expect(items.nth(1)).toContainText('It names the path of the project repository.')
  await expect(page.getByTestId('guidance-send')).toBeDisabled()
  await items.nth(0).getByRole('button', { name: 'Show' }).click()
  expect(await selected(page)).toBe('HeldOut')
  await shoot(page, 'guidance', 'refused')

  // C7.3: one message is one task.tell; it waits for the next try's brief, then is in the brief of try 1.
  const text = 'Prefer one small function with a plain loop.'
  await box.fill(text)
  await expect(page.getByTestId('guidance-send')).toBeEnabled()
  await page.getByTestId('guidance-send').click()
  const message = page.getByTestId('guidance-message')
  await expect(message).toHaveCount(1)
  await expect(message).toContainText(text)
  await expect(message).toContainText('owner')
  await expect(message.getByTestId('guidance-life')).toContainText('Waiting for the next try’s brief', {
    timeout: 30_000,
  })
  await expect(box).toHaveValue('')
  // GDN-3: each message shows its identifier, Ratchet's own (G1, G2…).
  await expect(message.getByTestId('guidance-id')).toHaveText('G1')
  const commands = await (await request.get(`${ui.url}/api/projects/${id}/commands`)).json()
  expect((commands as { commands: { action: string }[] }).commands.map((c) => c.action)).toEqual(['task.tell'])
  await shoot(page, 'guidance', 'waiting-for-brief')

  await s.tickToEnd()
  await expect(message.getByTestId('guidance-life')).toContainText('In the brief of try 1', { timeout: 30_000 })
  const brief = s.agentRuns().find((run) => run.taskId === 'add' && run.attempt === 1)?.prompt ?? ''
  expect(brief).toContain(text)
  // GDN-3: the life ends with the outcome of the try the message reached.
  await expect(message.getByTestId('guidance-after')).toContainText('try 1: done: it passed every check and was kept', {
    timeout: 30_000,
  })
  // The task is finished now: the thread stays, the composer goes.
  await expect(page.getByTestId('guidance-finished')).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId('guidance-composer')).toHaveCount(0)
  // The task's timeline names the operator in words, apart from the event.
  await expect(page.getByTestId('task-timeline')).toContainText('for the next try · owner, in this interface')
  await shoot(page, 'guidance', 'in-the-brief')

  const axe = await new AxeBuilder({ page }).include('[data-testid="guidance-panel"]').analyze()
  expect(axe.violations).toEqual([])

  // A message in a brief, not delivered during a try, has no worker's words under it.
  await expect(page.getByTestId('guidance-words')).toHaveCount(0)

  // C7.4: a reviewer's run offers no composer: guidance goes to workers only.
  await page.goto(`${ui.url}/p/${id}/runs/add.a1.verify`)
  await expect(page.getByTestId('transcript-header')).toContainText('Reviewer · add try 1', { timeout: 30_000 })
  await expect(page.getByTestId('guidance-composer')).toHaveCount(0)
})

test('C7 a running Claude Code worker reads the message at its next step; the try is marked guided', async ({
  page,
  ui,
  request,
}) => {
  test.setTimeout(120_000)
  // The stand-in keeps working 30 s after it reads the message, as a real worker would; the page says "read"
  // within about 5 s (the server's 2 s look, the page's 3 s refresh), and the ladder and the Agents tree say
  // "guided" while it still works: the margin is for a loaded machine. Once it has read the message it says
  // so, as the brief asks a real worker to (follow-up item 4).
  const says = 'I read the operator’s guidance ({id}) and wrote the file in one go. The check passes.'
  const s = createWorkerSandbox({ worker: 'claude', workerLingerSeconds: 30, workerSays: says })
  try {
    // The stand-in repeats one tool call every 200 ms while it waits; Ratchet's loop guard (six identical calls)
    // would stop it before a person has typed anything. Off for this sandbox: the test is about guidance.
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
    await page.goto(`${ui.url}/p/${id}/now`)
    await page.getByTestId('guide-worker').click()
    await expect(page).toHaveURL(/tasks\/B#guidance-text$/)
    await expect(page.getByTestId('guidance-text')).toBeInViewport()

    // C7.1: while try 1 runs on a runner that reads messages, the composer says it gets it at its next step.
    await expect(page.getByTestId('guidance-where')).toContainText('The worker on try 1 reads it at its next step.', {
      timeout: 30_000,
    })
    const text = 'Write the file in one go.'
    await page.getByTestId('guidance-text').fill(text)
    await expect(page.getByTestId('guidance-send')).toBeEnabled()
    await page.getByTestId('guidance-send').click()

    // C7.3: delivered at a step of try 1, with the time.
    const life = page.getByTestId('guidance-message').getByTestId('guidance-life')
    await expect(life).toContainText('Read by the worker at a step of try 1', { timeout: 30_000 })
    // GDN-5 while it matters (FU2 lane D item 2): the running try is marked guided in the ladder now.
    await expect(page.getByTestId('try-row').filter({ hasText: 'Try 1' })).toContainText('guided', {
      timeout: 10_000,
    })
    await shoot(page, 'guidance', 'delivered')
    // And in the Agents tree, on the running worker's run.
    await page.goto(`${ui.url}/p/${id}/agents`)
    const run = page.locator('[data-testid="agents-run"][data-run$="B.a1.worker"]')
    await expect(run).toContainText('guided', { timeout: 10_000 })
    await shoot(page, 'guidance', 'agents-guided-running')
    // All said while the worker still works, from the runner's receipt: Ratchet journals it when the try ends.
    expect(s.journal().filter((e) => e.type === 'guidance.delivered')).toEqual([])
    expect(await tick.done).toBe(0)

    // C7.4: once Ratchet has collected the run, its record keeps the try marked in the ladder and the tree.
    await page.goto(`${ui.url}/p/${id}/tasks/B`)
    await expect(page.getByTestId('try-row').filter({ hasText: 'Try 1' })).toContainText('guided', {
      timeout: 30_000,
    })
    await page.goto(`${ui.url}/p/${id}/agents`)
    await expect(run).toContainText('guided', { timeout: 30_000 })

    // C7.3 / AGT-6: once the worker's run has ended, its transcript shows the operator's message, marked, where
    // Ratchet's records place it (the stream of Claude Code never carries a hook's text; lane C reads steer.jsonl).
    await page.goto(`${ui.url}/p/${id}/runs/B.a1.worker`)
    const next = page.getByTestId('transcript-next-operator')
    await expect(next).toBeEnabled({ timeout: 30_000 })
    await expect(next).toContainText('(1)')
    await next.click()
    await expect(page.getByTestId('transcript-operator')).toContainText(text)
    await shoot(page, 'guidance', 'transcript-operator')

    // Follow-up item 4: under the delivered message, the worker's own sentence about it, quoted (never a
    // verdict), linked to its place in the transcript; its other sentence names no guidance and is not quoted.
    await page.goto(`${ui.url}/p/${id}/tasks/B`)
    const quoted = page.getByTestId('guidance-message').getByTestId('guidance-words')
    await expect(quoted).toContainText('What the worker wrote about it:', { timeout: 30_000 })
    await expect(quoted.locator('blockquote')).toHaveCount(1)
    await expect(quoted).toContainText('“I read the operator’s guidance (G1) and wrote the file in one go.”')
    await expect(quoted).not.toContainText('The check passes.')
    await expect(page.getByTestId('guidance-panel')).not.toContainText(/followed/i)
    await shoot(page, 'guidance', 'worker-words')
    await quoted.getByTestId('guidance-words-link').click()
    await expect(page).toHaveURL(new RegExp(`/p/${id}/runs/B\\.a1\\.worker\\?event=`))
    const reached = page.locator('[data-testid="transcript-row"].active')
    await expect(reached).toHaveCount(1, { timeout: 30_000 })
    await expect(reached).toContainText('I read the operator’s guidance (G1)')
    await expect(reached).toBeInViewport()

    // Nothing else may send what the composer refuses: the guidance route checks it as well.
    const refused = await request.post(`${ui.url}/api/projects/${id}/guidance`, {
      headers: WRITE_HEADERS,
      data: { target: { kind: 'task', taskId: 'B' }, text: `See ${s.stateDir}/tasks.` },
    })
    expect(refused.status()).toBe(400)
  } finally {
    s.dispose()
  }
})
