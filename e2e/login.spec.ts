/**
 * SEC-1 in the browser (lane A, FU2 item 4; lane Q's `sec1-login-forgets-the-page-asked-for.md`): a page asked
 * for without a session (a bookmark, a link opened on the phone) shows the login, and after it that page, not
 * the project list. The page to return to is a page of this server only.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { startUiServer, type UiServer } from './support/server.ts'

let ui: UiServer | null = null
test.afterEach(async () => {
  await ui?.close()
  ui = null
})

test('SEC-1 a page asked for without a session opens after the login; a return address off this server is not followed', async ({
  page,
}) => {
  ui = await startUiServer({ args: ['--require-login'] })
  const token = readFileSync(join(ui.dataDir, 'token'), 'utf8').trim()
  const wanted = '/projects/new?from=bookmark'

  await page.goto(`${ui.url}${wanted}`)
  await expect(page).toHaveURL(`${ui.url}/login?next=${encodeURIComponent(wanted)}`)
  await page.getByTestId('login-token').fill(token)
  await page.getByTestId('login-submit').click()
  await expect(page).toHaveURL(`${ui.url}${wanted}`)
  await expect(page.getByRole('heading', { name: 'New project' })).toBeVisible()

  // A return address that leaves this server, or leads to the login again, ends on the project list.
  for (const next of ['//evil.example/p', 'https://evil.example/p', '/login?next=%2Fp']) {
    await page.context().clearCookies()
    await page.goto(`${ui.url}/login?next=${encodeURIComponent(next)}`)
    await page.getByTestId('login-token').fill(token)
    await page.getByTestId('login-submit').click()
    await expect(page, next).toHaveURL(`${ui.url}/`)
  }
})
