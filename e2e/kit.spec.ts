import { expect, test } from '@playwright/test'

test('dialogs in a real browser: focus moves in, Escape closes, focus returns', async ({ page }) => {
  await page.goto('/__kit')
  const opener = page.getByTestId('kit-open-dialog')
  await opener.click()
  const dialog = page.getByRole('dialog', { name: 'Add a project' })
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true)
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(opener).toBeFocused()
})

test('the virtual list keeps a few dozen rows in the page out of 5,000 and scrolls to the end', async ({ page }) => {
  await page.goto('/__kit')
  const list = page.getByTestId('kit-vlist')
  await expect(list.getByText('Event 1:', { exact: false }).first()).toBeVisible()
  expect(await list.locator('[role="listitem"]').count()).toBeLessThan(80)
  await list
    .locator('div')
    .first()
    .evaluate((el) => {
      const scroller = el.scrollHeight > el.clientHeight ? el : (el.firstElementChild as HTMLElement)
      scroller.scrollTop = scroller.scrollHeight
    })
  await expect(list.getByText('Event 5000:', { exact: false })).toBeVisible()
})

test('TESTING §4.5: agent text with script, handlers, javascript: links and remote images is inert', async ({
  page,
}) => {
  const requests: string[] = []
  page.on('request', (request) => requests.push(request.url()))
  const dialogs: string[] = []
  page.on('dialog', async (d) => {
    dialogs.push(d.message())
    await d.dismiss()
  })
  await page.goto('/__kit')
  const text = page.getByTestId('kit-agent-text')
  await expect(text).toContainText('<script>alert(1)</script>')
  expect(await text.locator('script, img, iframe').count()).toBe(0)
  await text.getByText('a javascript link').click()
  expect(dialogs).toEqual([])
  expect(requests.filter((url) => url.includes('example.org'))).toEqual([])
  await expect(text.getByRole('link', { name: 'a web link' })).toHaveAttribute('rel', /noopener/)
})

test('the menu opens with the keyboard and moves with arrows', async ({ page }) => {
  await page.goto('/__kit')
  const trigger = page.getByTestId('kit-menu')
  await trigger.focus()
  await page.keyboard.press('ArrowDown')
  await expect(page.getByTestId('kit-menu-a')).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(page.getByTestId('kit-menu-b')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
  await expect(page.getByRole('menu')).toHaveCount(0)
})

test('a diff draws unchanged and empty lines one line tall, aligned with changed ones', async ({ page }) => {
  await page.goto('/__kit')
  const diff = page.getByTestId('kit-diff')
  const added = diff.locator('[data-op="add"]').first()
  const same = diff.locator('[data-op="same"]')
  await expect(added).toBeVisible()
  const addedBox = await added.boundingBox()
  for (const line of await same.all()) {
    const box = await line.boundingBox()
    expect(box?.height).toBeCloseTo(addedBox?.height ?? 0, 0)
    // The text column starts where the changed line's does.
    const text = await line.locator('.text').boundingBox()
    const addedText = await added.locator('.text').boundingBox()
    expect(text?.x).toBeCloseTo(addedText?.x ?? 0, 0)
  }
  expect(await same.count()).toBe(3)
})
