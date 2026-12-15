import { svelte } from '@sveltejs/vite-plugin-svelte'
import { svelteTesting } from '@testing-library/svelte/vite'
import { configDefaults, defineConfig } from 'vitest/config'
import { BaseSequencer, type TestSpecification } from 'vitest/node'
import { unitWorkers } from './tools/jobs.ts'

/**
 * Longest file first, across projects. Vitest's own order queues the projects one after another (by name)
 * and puts the slowest file first only within each, so the long sandbox files of `tools` start seconds
 * late and end the run alone. The same files run with the same isolation; only the start order differs.
 * Files with no recorded duration (new ones) go first, as in Vitest's own order.
 */
class LongestFirst extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const ordered = await super.sort(files)
    const duration = (spec: TestSpecification) =>
      this.ctx.cache.getTestSpecificationResult(spec)?.duration ?? Number.POSITIVE_INFINITY
    return ordered.sort((a, b) => duration(b) - duration(a))
  }
}

/**
 * Budget tests (RULINGS 31): files named `*.budget.test.ts` only measure, and run only in
 * `npm run test:budgets` (RATCHET_UI_BUDGETS=1), which runs everything else too with its bounds enforced
 * (`tools/budgets/budget.ts`). The gate leaves them out.
 */
const exclude =
  process.env.RATCHET_UI_BUDGETS === '1' ? configDefaults.exclude : [...configDefaults.exclude, '**/*.budget.test.ts']

/**
 * One `npm test` runs every unit and integration suite:
 *  - shared, server: plain Node
 *  - tools: the sandbox and fixture tools (lane Q), plain Node; sandboxes run the vendored Ratchet
 *  - web: Svelte components in happy-dom
 * Browser end-to-end tests are Playwright's (`npm run test:e2e`); live-agent tests are opt-in
 * (docs/specs/TESTING.md).
 */
export default defineConfig({
  test: {
    sequence: { sequencer: LongestFirst },
    // At most this many test files at once (RATCHET_UI_JOBS, default 6): the machine is shared (tools/jobs.ts).
    maxWorkers: unitWorkers(),
    projects: [
      {
        test: {
          name: 'shared',
          environment: 'node',
          include: ['packages/shared/test/**/*.test.ts'],
          exclude,
        },
      },
      {
        test: {
          name: 'server',
          environment: 'node',
          include: ['packages/server/test/**/*.test.ts'],
          exclude,
          testTimeout: 20_000,
        },
      },
      {
        test: {
          name: 'safety',
          environment: 'node',
          include: ['test/safety/**/*.test.ts'],
          exclude,
          testTimeout: 60_000,
          hookTimeout: 120_000,
        },
      },
      {
        test: {
          name: 'tools',
          environment: 'node',
          include: ['tools/**/test/**/*.test.ts'],
          exclude,
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
      {
        plugins: [svelte({ configFile: './packages/web/svelte.config.js' }), svelteTesting()],
        test: {
          name: 'web',
          environment: 'happy-dom',
          // virtua ships .svelte files; they must go through the Svelte plugin like our own.
          server: { deps: { inline: ['virtua'] } },
          include: ['packages/web/test/**/*.test.ts'],
          exclude,
        },
      },
    ],
  },
})
