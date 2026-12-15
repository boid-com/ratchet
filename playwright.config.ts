import { defineConfig, devices } from '@playwright/test'
import { browserWorkers } from './tools/jobs.ts'

/**
 * End-to-end tests drive the real server serving the built client (`npm run build` first).
 *
 * Several worktrees run this at once, so the port is derived from the checkout's path: each worktree gets
 * its own stable port in 8800..9799. `RATCHET_UI_E2E_PORT` overrides it.
 */
function portForCheckout(): number {
  let hash = 0
  for (const char of process.cwd()) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return 8800 + (hash % 1000)
}

const PORT = Number(process.env.RATCHET_UI_E2E_PORT ?? portForCheckout())

/** `npm run test:budgets` (RULINGS 31): bounds are enforced and @budget tests run. */
const BUDGETS = process.env.RATCHET_UI_BUDGETS === '1'

export default defineConfig({
  testDir: './e2e',
  // A test waits generously for what it expects (RULINGS 31): how fast it comes is the budget suite's
  // business, not the gate's. 30 s for one expectation, 90 s for a whole test.
  timeout: 90_000,
  expect: { timeout: 30_000 },
  outputDir: './test-results',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: 'playwright-report' }],
    // The landing gate reads which tests were flaky from this (RULINGS 32, tools/verify.mjs).
    ...(process.env.RATCHET_UI_E2E_JSON ? [['json', { outputFile: process.env.RATCHET_UI_E2E_JSON }] as const] : []),
  ],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  // Tests tagged @slow are a project of their own, listed first, so the workers start them first instead of
  // finishing the run with one of them alone. Together the two projects run every test exactly once.
  // Tests tagged @budget only measure (RULINGS 31): the gate leaves them out; `npm run test:budgets` runs
  // every test, bounds enforced, two at a time.
  projects: BUDGETS
    ? [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }]
    : [
        { name: 'chromium-slow', grep: /@slow/, grepInvert: /@budget/, use: { ...devices['Desktop Chrome'] } },
        { name: 'chromium', grepInvert: /@slow|@budget/, use: { ...devices['Desktop Chrome'] } },
      ],
  // Browsers at once: two thirds of RATCHET_UI_JOBS (default 4; tools/jobs.ts), the budget suite its own 2.
  workers: BUDGETS ? 2 : browserWorkers(),
  webServer: {
    // A throwaway data directory: tests never touch the real one (ARCHITECTURE §8). One per checkout (its port
    // is the checkout's), emptied at every start, so runs do not leave one directory each behind.
    command: `d="\${TMPDIR:-/tmp}/ratchet-ui-e2e-${PORT}"; rm -rf "$d" && mkdir -p "$d" && exec node packages/server/src/main.ts --port ${PORT} --data "$d"`,
    url: `http://127.0.0.1:${PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 30_000,
  },
})
