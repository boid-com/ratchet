/**
 * The task lint (QUALITY.md section Q8): defects of a task that the supervisor can see without running
 * anything and without a model, found before a worker is spent on them.
 *
 * In the platformer run 27 of 154 attempts died on such defects: a contract test that names a test
 * driver nobody committed, a required file the task's own scope forbids, an artifact under a git-ignored
 * path, a goal that names the repository (which the trespass monitor kills a worker for repeating).
 *
 * `lintTask` is a pure function of the task record, the text of its contract files and three questions
 * about the tree the task starts from. It never reads a file itself.
 */
import { matchAny } from './globs.mjs'
import { trespassMatcher } from './trespass.mjs'

/** The defect codes, in the order they are reported. */
export const LINT_CODES = Object.freeze(['names-forbidden-path', 'missing-protected-file', 'artifact-outside-scope', 'artifact-ignored', 'too-broad'])

/** A repository-relative path with at least one directory and a file extension that starts with a letter. */
const PATH_SHAPE = /^[A-Za-z0-9_@.+-]+(?:\/[A-Za-z0-9_@.+-]+)+\.[A-Za-z][A-Za-z0-9]{0,7}$/

/** A word that ends like a file name. */
const FILE_EXTENSION = /\.[A-Za-z][A-Za-z0-9]{0,7}$/

/**
 * Normalize a word that may name a file of the repository: a leading `./` or `res://` is dropped.
 * @param {string} word
 * @returns {string | null} the repository-relative path, or null when the word is not shaped like one
 */
export function asRepoPath(word) {
  const text = word.replace(/^res:\/\//, '').replace(/^(?:\.\/)+/, '')
  if (!PATH_SHAPE.test(text)) return null
  if (text.split('/').some((part) => part === '..' || part === '.')) return null
  return text
}

/**
 * The repository paths a piece of code names in string literals (single, double or backtick quotes).
 * @param {string} text the content of a source file
 * @returns {string[]} distinct paths, in order of first appearance
 */
export function pathsInCode(text) {
  const found = []
  for (const match of text.matchAll(/(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g)) {
    const path = asRepoPath(match[2])
    if (path !== null && !found.includes(path)) found.push(path)
  }
  return found
}

/**
 * The repository paths a piece of prose names: words in backticks, and bare words shaped like a path
 * with a directory and an extension. A trailing full stop, comma, colon or bracket is not part of a path.
 * @param {string} text a goal or an acceptance statement
 * @returns {string[]} distinct paths, in order of first appearance
 */
export function pathsInProse(text) {
  const found = []
  const add = (word) => {
    const trimmed = word.replace(/^[("'[]+/, '').replace(/[)"'\].,;:!?]+$/, '')
    const path = asRepoPath(trimmed)
    if (path !== null && !found.includes(path)) found.push(path)
  }
  for (const match of text.matchAll(/`([^`\n]+)`/g)) add(match[1].trim())
  for (const word of text.replace(/`[^`\n]+`/g, ' ').split(/\s+/)) {
    if (word.includes('/') && FILE_EXTENSION.test(word.replace(/[)"'\].,;:!?]+$/, ''))) add(word)
  }
  return found
}

/**
 * Lint one task.
 *
 * @param {object} task the task record
 * @param {object} facts
 * @param {Record<string, string>} [facts.contractTexts] the content of the task's contract files, by path
 * @param {(path: string) => boolean} facts.exists whether a path exists in the tree the task starts
 *   from (the integration tip plus the contract files)
 * @param {(path: string) => boolean} facts.isProtected whether no worker of this task may write the path
 * @param {(path: string) => boolean} [facts.isIgnored] whether git ignores the path
 * @param {readonly string[]} [facts.forbiddenTexts] texts no task may contain: the repository path, the
 *   state directory
 * @param {{ maxScopeGlobs?: number, maxGoalChars?: number, maxAcceptance?: number }} [facts.limits] 0 or
 *   absent: no limit. They bind planned tasks only
 * @returns {{ code: string, message: string }[]} empty when nothing was found
 */
export function lintTask(task, { contractTexts = {}, exists, isProtected, isIgnored = () => false, forbiddenTexts = [], limits = {} }) {
  const problems = []
  const add = (code, message) => problems.push({ code, message })
  const prose = [task.title, task.goal, ...task.acceptance]

  // 1. Text a worker would be killed for repeating (the trespass monitor, DESIGN.md section 9.4).
  const everything = [...prose, task.check.cmd, ...task.extraChecks.filter((extra) => extra.origin !== 'verifier').map((extra) => extra.cmd)].join('\n')
  const forbidden = trespassMatcher({ patterns: forbiddenTexts.filter((text) => text !== '').map((text) => ({ label: 'forbidden path', text, before: true, after: true })) })
  if (forbidden(everything).length > 0 || /(^|[\s"'`(/])\.ratchet(\/|\b)/i.test(everything)) {
    add('names-forbidden-path', 'the task names the project repository or the supervisor\'s directory; a role that repeats that path is refused or stopped. Name files by their path inside the checkout')
  }

  // 2. A contract file that names a file no worker can supply.
  const missing = []
  for (const [file, text] of Object.entries(contractTexts)) {
    for (const path of pathsInCode(text)) {
      if (!exists(path) && isProtected(path) && !missing.some((entry) => entry.path === path)) missing.push({ path, file })
    }
  }
  for (const { path, file } of missing) {
    add('missing-protected-file', `${file} names ${path}, which does not exist and is protected, so no worker can create it. Add it to the task's contract files or commit it first`)
  }

  // 3. A file the task asks for that the task itself rules out.
  const asked = []
  for (const text of prose) {
    for (const path of pathsInProse(text)) if (!asked.includes(path)) asked.push(path)
  }
  for (const path of asked) {
    if (exists(path)) continue
    if (isProtected(path)) {
      add('artifact-outside-scope', `the task asks for ${path}, which does not exist and is protected, so the worker cannot create it`)
    } else if (task.scope.length > 0 && !matchAny(task.scope, path)) {
      add('artifact-outside-scope', `the task asks for ${path}, which no glob of its scope (${task.scope.join(', ')}) allows the worker to create`)
    } else if (isIgnored(path)) {
      add('artifact-ignored', `the task asks for ${path}, which git ignores: it would never be part of the change`)
    }
  }

  // 4. A planned task that is more than one attempt's work (first-try acceptance fell from 0.62 to 0.35
  //    between four and nine scope globs in the run this lint was written from).
  if (task.origin === 'planner') {
    const over = []
    if (limits.maxScopeGlobs > 0 && task.scope.length > limits.maxScopeGlobs) over.push(`${task.scope.length} scope globs (at most ${limits.maxScopeGlobs})`)
    if (limits.maxGoalChars > 0 && task.goal.length > limits.maxGoalChars) over.push(`a goal of ${task.goal.length} characters (at most ${limits.maxGoalChars})`)
    if (limits.maxAcceptance > 0 && task.acceptance.length > limits.maxAcceptance) over.push(`${task.acceptance.length} acceptance statements (at most ${limits.maxAcceptance})`)
    if (over.length > 0) add('too-broad', `the task has ${over.join(', ')}: split it into tasks that each change one thing`)
  }
  return problems
}

/** FLOW.md F11.8: the code of a task whose check runs the whole suite (kept apart from `LINT_CODES`). */
export const FULL_SUITE = 'full-suite'

/**
 * A task whose own check (or a visible extra check) is, or contains, the suite's command (FLOW.md F11.8): the
 * gate and the batch run the suite; the task's check should be the tests that prove this task. Pure.
 * @param {object} config
 * @param {object} task
 * @returns {{ code: string, message: string } | null}
 */
export function fullSuiteProblem(config, task) {
  const suite = config.project.regression.cmd?.trim() ?? ''
  if (suite === '') return null
  const commands = [task.check.cmd, ...(task.extraChecks ?? []).filter((extra) => extra.origin !== 'verifier').map((extra) => extra.cmd)]
  const found = commands.find((cmd) => typeof cmd === 'string' && cmd.includes(suite))
  if (found === undefined) return null
  return { code: FULL_SUITE, message: `the task's check runs the whole test suite (\`${suite}\`), which the gate and the batched run already run; name the tests that prove this task instead` }
}

/**
 * One text for a list of lint problems, for a rejection's detail and for the planner.
 * @param {readonly { code: string, message: string }[]} problems
 * @returns {string}
 */
export function lintText(problems) {
  return problems.map((problem) => `${problem.code}: ${problem.message}`).join('; ')
}
