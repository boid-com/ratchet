/**
 * Task profiles (QUALITY.md section Q2): what a worker is asked to be for one task, and the few places
 * where that changes how the task is briefed and gated.
 *
 * A profile is a row of one table, `PROFILE_POLICY`. Every module that treats profiles differently reads
 * its answer from that row, so the whole difference between a builder, a refactorer and a test steward is
 * visible here and nowhere else. A task without a `profile` is a `builder`, and the builder's row is the
 * behaviour of every task before profiles existed.
 */
import { matchAny } from './globs.mjs'

/** The profile of a task record that names none. */
export const DEFAULT_PROFILE = 'builder'

/** Every task profile. */
export const TASK_PROFILES = Object.freeze(['builder', 'refactorer', 'test-steward'])

/**
 * What each profile changes.
 *
 * - `regression`: `"schedule"` follows `project.regression.schedule`; `"gate"` runs the full suite in the
 *   done gate whatever the schedule, and requires a regression command.
 * - `writesTests`: whether the task may change protected paths it names (`rewrites`) and add files inside
 *   its scope where a protected glob would otherwise forbid it.
 * - `needsScope`: whether an empty scope is refused at admission.
 */
export const PROFILE_POLICY = Object.freeze({
  builder: Object.freeze({ regression: 'schedule', writesTests: false, needsScope: false }),
  refactorer: Object.freeze({ regression: 'gate', writesTests: false, needsScope: false }),
  'test-steward': Object.freeze({ regression: 'gate', writesTests: true, needsScope: true }),
})

/** The brief's rules for a refactorer (QUALITY.md Q2). Fixed text, under 1,200 characters. */
export const REFACTORER_RULES = [
  'You are a worker in an unattended run supervised by ratchet. This task is a refactoring. The rules:',
  '',
  '1. Change structure, never behaviour. The supervisor runs the whole test suite on your result; one test that changes its answer rejects the work.',
  '2. Do not edit, add or delete tests. They are protected; changes to them are undone or rejected.',
  '3. Fix the one problem the task names (a file that is too long, a block that exists more than once). Do not fix anything else you notice.',
  '4. Touch only code that tests cover. The supervisor plants mistakes in the code you moved or changed; if no test notices them, the work is rejected.',
  '5. Prefer moving code to writing code. Add no feature, no option and no comment about the refactoring.',
  '6. Keep every name other files use working: when you move something, update the places that use it.',
  "7. The task's check command measures the problem and decides whether it is gone. When it passes, stop.",
  '8. If that cannot be done without changing behaviour or a test, file a blocked report (see the end).',
  '',
  'The supervisor runs the check and the suite itself, on a clean copy of the files you leave in this working directory. Nothing else you do is looked at.',
].join('\n')

/** The brief's rules for a test steward (QUALITY.md Q2). Fixed text, under 1,200 characters. */
export const TEST_STEWARD_RULES = [
  'You are a worker in an unattended run supervised by ratchet. This task is about tests only. The rules:',
  '',
  '1. Change test files only, and only the ones the task allows (its scope). Do not change product code: if a test cannot be written without changing it, file a blocked report.',
  '2. A test must fail when the behaviour it names is broken and pass when it is right. A test that reads source text, asserts nothing, or depends on timing or on the order of other tests is rejected.',
  '3. Do not weaken what existing tests assert. When you merge or shorten tests, every case they covered must still be covered.',
  "4. The task's check command decides whether the task is done. Your own judgement does not count.",
  '5. When the check passes, stop. Do not add tests the task did not ask for.',
  '6. If you cannot proceed, file a blocked report as described at the end, instead of working around the problem.',
  '',
  'The supervisor runs the check and the whole test suite itself, on a clean copy of the files you leave in this working directory. Nothing else you do is looked at.',
].join('\n')

/**
 * @param {{ profile?: string } | null | undefined} task a task record
 * @returns {string} its profile; `builder` when the record names none
 */
export function profileOf(task) {
  return typeof task?.profile === 'string' && Object.hasOwn(PROFILE_POLICY, task.profile) ? task.profile : DEFAULT_PROFILE
}

/**
 * @param {{ profile?: string } | null | undefined} task
 * @returns {{ regression: 'schedule' | 'gate', writesTests: boolean, needsScope: boolean }} the task's row
 */
export function policyOf(task) {
  return PROFILE_POLICY[profileOf(task)]
}

/**
 * Whether a task is a rewrite of protected files (QUALITY.md Q11): a `test-steward` task that names files
 * to rewrite. It always goes to the verifier, which reviews what the tests assert, not a counterexample
 * against product behaviour. When it rewrites tests (`rewritesTests`) it needs more.
 * @param {{ profile?: string, rewrites?: string[] }} task
 * @returns {boolean}
 */
export function isTestRewrite(task) {
  return policyOf(task).writesTests && (task.rewrites ?? []).length > 0
}

/**
 * Whether a rewrite changes tests (QUALITY.md Q11): it is admitted only with a reviewer and a kill set,
 * takes the preservation step in the done gate, and is never accepted unreviewed. The repair of the test
 * selector (FLOW.md F11.7) rewrites the selector's script only: the script catches no planted bug, and
 * what proves the repair is the cases its check runs and the batched suite that found the misses.
 * @param {object} config the project configuration
 * @param {{ profile?: string, rewrites?: string[] }} task
 * @returns {boolean}
 */
export function rewritesTests(config, task) {
  const script = config.project.regression.select?.script
  return isTestRewrite(task) && task.rewrites.some((path) => path !== script)
}

/**
 * The rules section of a worker brief for a profile, or null for a builder (the brief then uses the
 * rules of DESIGN.md section 8.1 unchanged).
 * @param {string} profile
 * @returns {string | null}
 */
export function rulesFor(profile) {
  if (profile === 'refactorer') return REFACTORER_RULES
  if (profile === 'test-steward') return TEST_STEWARD_RULES
  return null
}

/**
 * The protected paths a task may change after all (QUALITY.md Q2): for a profile that writes tests, the
 * paths its `rewrites` lists and every path that matches its scope and does not exist on the contract
 * base. For every other profile, nothing.
 *
 * @param {object} task
 * @param {(path: string) => boolean} existsAtBase whether a path exists on the task's contract base
 * @returns {(path: string) => boolean} whether the task may change `path` although it is protected
 */
export function writableProtected(task, existsAtBase) {
  if (!policyOf(task).writesTests) return () => false
  const rewrites = new Set(task.rewrites ?? [])
  return (path) => rewrites.has(path) || (task.scope.length > 0 && matchAny(task.scope, path) && !existsAtBase(path))
}

/**
 * The globs and paths the plugin's write guard lets a worker write although a protected glob covers
 * them (the task file's `writable`): the task's scope and its `rewrites`, for a profile that writes
 * tests. The guard cannot know what exists on the contract base, so it allows the whole scope; the done
 * gate still restores an existing protected file the task was not given to rewrite.
 * @param {object} task
 * @returns {string[]}
 */
export function writableGlobs(task) {
  return policyOf(task).writesTests ? [...new Set([...(task.rewrites ?? []), ...task.scope])] : []
}
