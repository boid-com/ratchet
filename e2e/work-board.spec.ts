import { expect, type Page, test } from '@playwright/test'
import { createSandbox, type Sandbox } from '../tools/sandbox/index.ts'
import { type ReviewServer, startReviewServer } from './support/review-server.ts'

const SHOTS = 'test-results/shots/work-board'

const lane = (page: Page, column: string) => page.locator(`[data-testid="board-lane"][data-column="${column}"]`)
const cardsIn = (page: Page, column: string) => lane(page, column).locator('[data-testid="task-card"]')

async function withSandbox(
  run: (s: Sandbox, server: ReviewServer) => Promise<void>,
  options: Parameters<typeof createSandbox>[0] = {},
) {
  const s = await createSandbox(options)
  let server: ReviewServer | null = null
  try {
    server = await startReviewServer({
      repo: s.repo,
      stateDir: s.stateDir,
      mode: 'operate',
      review: { previews: false },
    })
    await run(s, server)
  } finally {
    await server?.close()
    await s.dispose()
  }
}

test.describe('board and list on a real sandbox', () => {
  test('E3.1 the board and the list show tasks by state with the ready column in run order', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await withSandbox(async (s, server) => {
      await s.addTask('slugify')
      await s.addTask('mul', { override: { priority: 50 } })
      await s.addTask('add')
      await s.addTask('sum') // depends on add
      await page.goto(`${server.server.url}/p/${server.id}/work?view=board`)
      // Ratchet's order: mul (priority 50) first, then by creation: slugify, add; sum waits for add.
      await expect(cardsIn(page, 'ready')).toHaveCount(4)
      const ready = await cardsIn(page, 'ready').evaluateAll((cards) =>
        cards.map((c) => (c as HTMLElement).dataset.task),
      )
      const order = s.json<{ tasks: { ready?: string[] } }>(['status']).tasks.ready ?? []
      expect(ready.slice(0, 3)).toEqual(order.filter((id) => id !== 'sum').slice(0, 3))
      expect(ready[0]).toBe('mul')
      await expect(cardsIn(page, 'ready').filter({ hasText: 'sum' })).toContainText(/add/)
      await page.screenshot({ path: `${SHOTS}/board-1440.png` })

      // The filter bar (WRK-3): words narrow the board, the filter survives a reload, Clear brings all back.
      await page.getByTestId('filter-text').fill('mul')
      await expect(cardsIn(page, 'ready')).toHaveCount(1)
      await expect(page.getByTestId('filter-count')).toHaveText('1 of 4 tasks')
      await expect(page).toHaveURL(/[?&]q=mul/)
      await page.reload()
      await expect(cardsIn(page, 'ready')).toHaveCount(1)
      await page.getByTestId('filter-struggling').check()
      await expect(cardsIn(page, 'ready')).toHaveCount(0) // nothing here has struggled
      await page.getByTestId('filter-clear').click()
      await expect(cardsIn(page, 'ready')).toHaveCount(4)
      // At phone width the filter bar wraps instead of widening the page.
      await page.setViewportSize({ width: 390, height: 844 })
      await expect(page.getByTestId('work-filters')).toBeVisible()
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
      await page.screenshot({ path: `${SHOTS}/board-filters-390.png` })
      await page.setViewportSize({ width: 1440, height: 900 })

      await page.getByRole('tab', { name: /^List/ }).click()
      const rows = page.getByTestId('work-table').locator('tbody tr')
      await expect(rows).toHaveCount(4)
      await expect(rows.first()).toContainText('mul')
      await expect(rows.first()).toContainText('#1')
    })
  })

  test('E3.2 E3.3 dragging a ready task changes its priority with one command; an edit saves with one command and refuses what Ratchet cannot do', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await withSandbox(async (s, server) => {
      await s.addTask('slugify')
      await s.addTask('mul')
      await s.addTask('add')
      await page.goto(`${server.server.url}/p/${server.id}/work?view=board`)
      const order = () =>
        cardsIn(page, 'ready').evaluateAll((cards) => cards.map((c) => (c as HTMLElement).dataset.task))
      const card = (id: string) => lane(page, 'ready').locator(`[data-task="${id}"]`)
      await expect.poll(order).toEqual(['slugify', 'mul', 'add'])
      // The cards are measured once the actions are known (the move buttons give them their full height).
      await expect(card('add').getByTestId('move-up')).toBeVisible()

      // Drag add to the top: the new order is shown first, one command on confirming.
      const from = await card('add').boundingBox()
      const to = await card('slugify').boundingBox()
      if (!from || !to) throw new Error('the cards are not on screen')
      await page.mouse.move(from.x + 40, from.y + 12)
      await page.mouse.down()
      for (let i = 1; i <= 8; i++) await page.mouse.move(from.x + 40, from.y + 12 + ((to.y + 4 - from.y - 12) * i) / 8)
      await page.mouse.up()
      const strip = page.getByTestId('reorder-strip')
      await expect(strip).toContainText('add will run before slugify')
      await expect.poll(order).toEqual(['add', 'slugify', 'mul'])
      await strip.getByTestId('reorder-confirm-press').click()
      await expect(page.getByTestId('reorder-done')).toContainText('add now runs before slugify')
      expect(s.task('add').priority).toBe(99)
      expect(s.json<{ tasks: { ready?: string[] } }>(['status']).tasks.ready?.[0]).toBe('add')
      // The board shows Ratchet's new order before anything else is moved (it arrives live).
      await expect.poll(order, { timeout: 30_000 }).toEqual(['add', 'slugify', 'mul'])

      // mul cannot sit between add and slugify by its own priority (slugify was made first): the nearest
      // place in the direction it was moved is offered, and says why.
      await card('mul').getByTestId('move-up').click()
      await expect(page.getByTestId('reorder-note')).toContainText('mul cannot go exactly there')
      await expect(strip).toContainText('mul will run before add')
      await strip.getByTestId('reorder-confirm-press').click()
      await expect(page.getByTestId('reorder-done')).toContainText('mul now runs before add')
      expect(s.task('mul').priority).toBe(98)
      await expect.poll(order).toEqual(['mul', 'add', 'slugify'])

      // Edit slugify: emptying its acceptance is refused beside the field; a new title saves in one command.
      await card('slugify').getByTestId('task-open').click()
      await page.getByTestId('task-edit').click()
      const form = page.getByTestId('task-form-edit')
      await expect(form.getByTestId('field-title')).not.toHaveValue('')
      await form.getByTestId('field-accept').fill('')
      await form.getByTestId('form-save').click()
      await expect(form.getByTestId('error-accept')).toContainText('cannot remove every statement')
      await form.getByTestId('field-accept').fill('slugify("A b") returns "a-b"')
      await form.getByTestId('field-title').fill('Implement slugify, lower case')
      // The lists too (WRK-5): files it may change, what it runs after, the requirement it serves.
      await form.getByTestId('task-extra').click()
      await form.getByTestId('field-scope').fill('src/**\nlib/**')
      await form.getByTestId('field-deps').fill('mul')
      await form.getByTestId('field-requirements').fill('R07')
      await form.getByTestId('form-save').click()
      await expect(form.getByTestId('form-status')).toContainText(/done/i)
      const edited = s.task('slugify')
      expect(edited.title).toBe('Implement slugify, lower case')
      expect(edited.acceptance).toEqual(['slugify("A b") returns "a-b"'])
      expect(edited.scope).toEqual(['src/**', 'lib/**'])
      expect(edited.deps).toEqual(['mul'])
      expect(edited.requirements).toEqual(['R07'])
      await page.screenshot({ path: `${SHOTS}/edit-1440.png` })

      // WRK-7: the panel keeps what was done and, once a try has started with it, says when.
      await page.keyboard.press('Escape')
      const panel = page.getByTestId('task-panel')
      await expect(panel.getByTestId('task-happened')).toContainText(/^Edit: done at /)
      await s.tickToEnd()
      await expect(panel.getByTestId('task-took-up')).toContainText(
        /^Then try 1 started at .*, with it in its brief\.$/,
        {
          timeout: 30_000,
        },
      )
    })
  })

  test('E3.4 E3.5 several tasks are withdrawn with one confirmation listing them; a blocked task is tried again; each says what happens first', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await withSandbox(
      async (s, server) => {
        await s.addTask('add', { worker: 'blocked-report' })
        await s.tickToEnd() // add files a blocked report
        expect(s.task('add').status).toBe('blocked')
        await s.addTask('mul')
        await s.addTask('slugify')
        await page.goto(`${server.server.url}/p/${server.id}/work?view=board`)
        await expect(cardsIn(page, 'blocked')).toHaveCount(1)

        // Withdraw two ready tasks at once.
        for (const id of ['mul', 'slugify'])
          await page.locator(`[data-task="${id}"] [data-testid="task-select"]`).check()
        await expect(page.getByTestId('selection-bar')).toContainText('2 tasks selected')
        await page.getByTestId('multi-task.withdraw').click()
        const confirm = page.getByTestId('multi-confirm')
        await expect(confirm.getByTestId('multi-targets').locator('li')).toHaveText([/^mul ·/, /^slugify ·/])
        await expect(confirm.getByTestId('confirm-consequence')).toHaveText(
          'mul, slugify will not run. Nothing else depends on them. Nothing that is running is stopped.',
        )
        await confirm.getByTestId('confirm-button').click()
        await lane(page, 'withdrawn').getByRole('button', { name: 'Show' }).click()
        await expect(cardsIn(page, 'withdrawn')).toHaveCount(2)
        expect(s.task('mul').status).toBe('superseded')

        // Try the blocked task again from its panel; the panel says what will happen, then that it did.
        await cardsIn(page, 'blocked').first().getByTestId('task-open').click()
        const action = page.locator('[data-testid="task-action"][data-action="task.retry"]')
        await expect(action).toContainText('add becomes ready again and runs when its turn comes')
        await action.getByTestId('task-command-press').click()
        await expect(page.getByTestId('task-happened')).toContainText(/Try again: done at/)
        await expect(cardsIn(page, 'ready').filter({ hasText: 'add' })).toHaveCount(1)
        await page.screenshot({ path: `${SHOTS}/after-actions-1440.png` })
      },
      { worker: 'solve' },
    )
  })

  test('WRK-6 several tasks are held with one reason; one is released; a blocked task is replaced by finished work', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await withSandbox(
      async (s, server) => {
        await s.addTask('add', { worker: 'blocked-report' })
        await s.addTask('mul')
        await s.tickToEnd() // add files a blocked report; mul is finished
        expect(s.task('add').status).toBe('blocked')
        expect(['accepted', 'merged']).toContain(s.task('mul').status)
        await s.addTask('slugify')
        await s.addTask('sum') // waits for add
        await page.goto(`${server.server.url}/p/${server.id}/work?view=board`)
        await expect(cardsIn(page, 'ready')).toHaveCount(2)

        // Hold both ready tasks at once: one confirmation, one reason, one command each.
        for (const id of ['slugify', 'sum'])
          await page.locator(`[data-task="${id}"] [data-testid="task-select"]`).check()
        await page.getByTestId('multi-task.hold').click()
        const confirm = page.getByTestId('multi-confirm')
        await expect(confirm.getByTestId('confirm-consequence')).toContainText('will not start until released')
        await expect(confirm.getByTestId('confirm-button')).toBeDisabled() // a hold needs its reason
        await confirm.getByTestId('multi-reason').fill('waiting for the art pass')
        await confirm.getByTestId('confirm-button').click()
        await expect(cardsIn(page, 'blocked')).toHaveCount(3, { timeout: 30_000 })
        for (const id of ['slugify', 'sum']) {
          expect(s.task(id).status).toBe('blocked')
          expect(s.task(id).statusReason).toBe('human-hold')
        }

        // Release one from its panel: it is ready again; the other stays held.
        await lane(page, 'blocked').locator('[data-task="slugify"]').getByTestId('task-open').click()
        const release = page.locator('[data-testid="task-action"][data-action="task.release"]')
        await expect(release).toContainText('slugify becomes ready again')
        await release.getByTestId('task-command-press').click()
        await expect(page.getByTestId('task-happened')).toContainText(/Release: done at/, { timeout: 30_000 })
        expect(s.task('slugify').status).toBe('ready')
        expect(s.task('sum').status).toBe('blocked')

        // Replace the blocked task by the finished mul: confirmed, then add is retired in its favour.
        await lane(page, 'blocked').locator('[data-task="add"]').getByTestId('task-open').click()
        const replace = page.locator('[data-testid="task-action"][data-action="task.replace"]')
        await replace.getByTestId('replace-with').selectOption('mul')
        await expect(replace).toContainText('add is retired in favour of mul')
        await replace.getByTestId('task-command-press').click()
        await page.getByTestId('confirm-button').click()
        await expect(page.getByTestId('task-happened')).toContainText(/Replace: done at/, { timeout: 30_000 })
        expect(s.task('add').status).toBe('superseded')
        expect(s.task('add').replacementTaskId).toBe('mul')
        await page.screenshot({ path: `${SHOTS}/hold-release-replace-1440.png` })
      },
      { worker: 'solve' },
    )
  })

  test('a task panel open while its task runs and is accepted reads its feedback once, and stays', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await withSandbox(async (s, server) => {
      await s.addTask('add')
      const reads: string[] = []
      page.on('request', (request) => {
        if (new URL(request.url()).pathname.endsWith('/feedback')) reads.push(request.url())
      })
      await page.goto(`${server.server.url}/p/${server.id}/work?view=board`)
      await cardsIn(page, 'ready').first().getByTestId('task-open').click()
      const panel = page.getByTestId('task-panel')
      await expect(panel).toHaveAttribute('data-task', 'add')
      await panel.getByTestId('feedback-open').click()
      await panel.getByTestId('feedback-text').fill('half-written')
      await s.tickToEnd() // add starts, runs and is accepted: the task changes many times under the panel
      await expect(cardsIn(page, 'for-your-look')).toHaveCount(1, { timeout: 30_000 })
      await expect(panel.getByTestId('feedback-text')).toHaveValue('half-written')
      // A change of the task is not a change of what its feedback is about.
      expect(reads).toHaveLength(1)
    })
  })

  test('WRK-9 a task that changes state moves to its new column, animated, and the view does not jump', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    // Every animation the page starts, with the task of the card it moves.
    await page.addInitScript(() => {
      const w = window as unknown as { __moved: string[] }
      w.__moved = []
      const original = Element.prototype.animate
      Element.prototype.animate = function (this: Element, ...args: Parameters<Element['animate']>) {
        const task =
          this.querySelector('[data-task]')?.getAttribute('data-task') ?? this.getAttribute('data-key') ?? null
        if (task) w.__moved.push(task)
        return original.apply(this, args)
      }
    })
    await withSandbox(async (s, server) => {
      await s.addTask('add')
      await s.addTask('slugify')
      await page.goto(`${server.server.url}/p/${server.id}/work?view=board`)
      await expect(cardsIn(page, 'ready')).toHaveCount(2)
      const board = page.getByTestId('work-board')
      await board.evaluate((el) => {
        el.scrollLeft = 120 // the owner has scrolled the board a little
      })
      const before = await board.evaluate((el) => ({ left: el.scrollLeft, page: window.scrollY }))

      await s.tickToEnd() // both are finished and wait for a look
      await expect(cardsIn(page, 'for-your-look')).toHaveCount(2, { timeout: 30_000 })
      await expect(cardsIn(page, 'ready')).toHaveCount(0)
      const moved = await page.evaluate(() => (window as unknown as { __moved: string[] }).__moved)
      expect(moved, 'each card travels to its new column').toEqual(expect.arrayContaining(['add', 'slugify']))
      expect(await board.evaluate((el) => ({ left: el.scrollLeft, page: window.scrollY }))).toEqual(before)

      // The list: a row whose place in the run order changes moves there, and the page stays where it was.
      await s.addTask('mul')
      await s.addTask('sum')
      await page.getByRole('tab', { name: /^List/ }).click()
      const rows = page.getByTestId('work-table').locator('tbody tr')
      const ready = () => rows.evaluateAll((trs) => trs.map((tr) => tr.getAttribute('data-key')).slice(0, 2))
      await expect.poll(ready).toEqual(['mul', 'sum'])
      await page.evaluate(() => {
        ;(window as unknown as { __moved: string[] }).__moved = []
      })
      const pageBefore = await page.evaluate(() => window.scrollY)
      expect(s.json(['task', 'priority', 'sum', '10'])).toBeTruthy()
      await expect.poll(ready, { timeout: 30_000 }).toEqual(['sum', 'mul'])
      const rowsMoved = await page.evaluate(() => (window as unknown as { __moved: string[] }).__moved)
      expect(rowsMoved, 'the rows travel to their new places').toEqual(expect.arrayContaining(['sum', 'mul']))
      expect(await page.evaluate(() => window.scrollY)).toBe(pageBefore)
    })
  })

  test('E3.6 adding a task explains the failing check and reports admission in words', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await withSandbox(async (s, server) => {
      await s.addTask('add')
      await s.tickToEnd() // add is accepted: its check passes from now on
      await page.goto(`${server.server.url}/p/${server.id}/work?view=board`)
      const open = async () => {
        await page.getByTestId('task-add').click()
        await expect(page.getByTestId('task-form')).toContainText('check fails today')
      }
      const fill = async (title: string, check: string) => {
        await page.getByTestId('field-title').fill(title)
        await page.getByTestId('field-goal').fill(`${title}, correctly.`)
        await page.getByTestId('field-check').fill(check)
        await page.getByTestId('field-scope').fill('src/**')
        await page.getByTestId('form-save').click()
      }
      await open()
      await page.getByTestId('field-requirements').fill('R07')
      await fill('Implement mul', 'node test/mul.check.mjs')
      await expect(page.getByTestId('form-admission')).toHaveText(
        /admitted: its check fails today as it should, so the task is ready to run\.$/,
      )
      // The requirement it serves reached Ratchet's record (task add --requirement).
      const added = s.tasks().find((t) => (t as { title?: string }).title === 'Implement mul') as
        | { requirements?: string[] }
        | undefined
      expect(added?.requirements).toEqual(['R07'])
      await page.keyboard.press('Escape')
      await expect(cardsIn(page, 'ready').filter({ hasText: 'Implement mul' })).toHaveCount(1)

      await open()
      await fill('Implement add again', 'node test/add.check.mjs')
      await expect(page.getByTestId('form-admission')).toHaveText(
        /not admitted: its check already passes today, so it cannot show the change/,
      )
      await page.screenshot({ path: `${SHOTS}/add-refused-1440.png` })
    })
  })
})
