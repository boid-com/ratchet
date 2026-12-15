/** RATCHET_UI_JOBS bounds test parallelism across the local suites. */
export const DEFAULT_JOBS = 6

/** The setting, checked: a whole number of workers, 1 or more. */
export function jobs(env: NodeJS.ProcessEnv = process.env): number {
  const text = env.RATCHET_UI_JOBS
  if (text === undefined || text === '') return DEFAULT_JOBS
  if (!/^\d{1,3}$/.test(text) || Number(text) < 1) {
    throw new Error(`RATCHET_UI_JOBS must be a whole number of workers, 1 or more, not "${text}"`)
  }
  return Number(text)
}

/** Vitest's `maxWorkers` for `npm test`. */
export const unitWorkers = (env: NodeJS.ProcessEnv = process.env): number => jobs(env)

/** Playwright's `workers` for `npm run test:e2e`. */
export const browserWorkers = (env: NodeJS.ProcessEnv = process.env): number =>
  Math.max(1, Math.round((jobs(env) * 2) / 3))
