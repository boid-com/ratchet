/**
 * Playwright fixtures for end-to-end tests against the real server (TESTING §1, WP Q3):
 *
 *   import { expect, test } from './support/fixtures.ts'
 *   test('…', async ({ page, ui, sandbox, request }) => {
 *     const s = await sandbox({ worker: 'solve-slowly' })
 *     const id = await addProject(request, ui, { repo: s.repo })
 *     await page.goto(`${ui.url}/p/${id}/now`)
 *   })
 *
 * `ui` is a server of its own for each test (free port, temporary data directory); `sandbox` makes
 * sandbox projects; both are stopped and removed after the test, whatever its outcome.
 */
import { test as base } from '@playwright/test'
import { createSandbox, type Sandbox, type SandboxOptions } from '../../tools/sandbox/index.ts'
import { startUiServer, type UiServer } from './server.ts'

export { expect } from '@playwright/test'
export { latency, recordFrames } from './frames.ts'
export { addProject, loginIfRequired, serves, WRITE_HEADERS } from './projects.ts'
export { shoot } from './shots.ts'

export const test = base.extend<{
  ui: UiServer
  sandbox: (options?: SandboxOptions) => Promise<Sandbox>
}>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright's fixture signature
  ui: async ({}, use) => {
    const server = await startUiServer()
    try {
      await use(server)
    } finally {
      await server.close()
    }
  },
  // biome-ignore lint/correctness/noEmptyPattern: Playwright's fixture signature
  sandbox: async ({}, use) => {
    const made: Sandbox[] = []
    try {
      await use(async (options) => {
        const s = await createSandbox(options)
        made.push(s)
        return s
      })
    } finally {
      await Promise.all(made.map((s) => s.dispose()))
    }
  },
})
