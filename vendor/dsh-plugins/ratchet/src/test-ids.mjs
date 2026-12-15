/**
 * The ids of tests (FLOW.md F11.2), shared by the test catalogue, the requirement audit (FL-4) and the flaky
 * ledger (FL-8). An id is opaque: split it only on its first two colons, since a suite's target may hold more.
 */

/** The suite `project.regression` is, until FL-11b's `project.suites`. */
export const REGRESSION_SUITE = 'regression'
/** The target that stands for a whole suite whose output names no tests. */
export const WHOLE_SUITE = '*'

export const testId = Object.freeze({
  /** A task's check: `main` is its own check, any other id an extra check's. */
  check: (taskId, checkId = 'main') => `check:${taskId}:${checkId}`,
  /** The `n`th check (from 0) of a requirement in `mission.requirements`. */
  mission: (requirementId, n) => `mission:${requirementId}:${n}`,
  suite: (suiteId, target) => `suite:${suiteId}:${target}`,
})

/**
 * Split a test id on its first two colons.
 * @param {string} id
 * @returns {{ what: string, owner: string, name: string } | null}
 */
export function parseTestId(id) {
  const a = typeof id === 'string' ? id.indexOf(':') : -1
  const b = a < 0 ? -1 : id.indexOf(':', a + 1)
  if (b < 0) return null
  return { what: id.slice(0, a), owner: id.slice(a + 1, b), name: id.slice(b + 1) }
}
