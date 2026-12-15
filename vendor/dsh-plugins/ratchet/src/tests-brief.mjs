/**
 * What agents are told of the test catalogue (FLOW.md F11.8, FL-11c): each role a slice made for its question,
 * inside a budget, never the catalogue itself. A worker's brief gets "## Tests for this task" (run these while
 * you work; the gate runs these; this runs later); the whole ranking goes to a file in the try's directory,
 * which costs nothing unless opened. A held-out check never appears in what a worker reads.
 */
import { writeFileSync } from 'node:fs'
import { matchAny } from './globs.mjs'
import { policyOf } from './profiles.mjs'
import { regressionDeferred } from './regression.mjs'
import { readReceipt } from './gate.mjs'
import { readStats } from './test-runs.mjs'
import { shellQuote } from './steward.mjs'
import { WHOLE_SUITE, parseTestId } from './test-ids.mjs'
import { catalogueOn, loadCatalogue, rank, unprotectedPaths } from './tests.mjs'

/** The heading of the block in a worker's brief. */
export const TESTS_HEADING = 'Tests for this task'
/** The name of the ranking file in the try's directory. */
export const RANKING_FILE = 'RATCHET-TESTS.md'
/** Rows of the ranking file before "and N more". */
const RANKING_ROWS = 200
/** Lines of a planner's or a reviewer's slice. */
export const SLICE_LINES = 5

/**
 * @param {object} config
 * @returns {boolean} whether workers are told (`tests.brief.block: "on"`, with the catalogue on)
 */
export function blockOn(config) {
  return catalogueOn(config) && config.tests.brief?.block === 'on'
}

/** Whole seconds for a person, at least 1. */
const seconds = (ms) => (Number.isFinite(ms) ? `${Math.max(1, Math.round(ms / 1000))} s` : '? s')

/**
 * The paths of the catalogue a task's scope covers (an empty scope covers none: it names no file).
 * @param {object} catalogue
 * @param {readonly string[]} scope
 * @returns {string[]}
 */
export function scopePaths(catalogue, scope) {
  return scope.length === 0 ? [] : Object.keys(catalogue.byPath).filter((path) => matchAny(scope, path))
}

/**
 * Render the block (FLOW.md F11.8). Pure. Lines are added in order of importance and the block stops before
 * it would exceed `maxChars`; the task's own check is always named.
 *
 * @param {object} input
 * @param {{ command: string, ms: number | null, why: string }[]} input.now ranked tests to run while working
 * @param {{ checkCmd: string, gateSuite: 'all' | 'selected' | 'none', laterSuite: boolean, rankingPath: string | null }} input.facts
 * @param {{ maxChars: number, maxTests: number, budgetSec: number }} input.limits
 * @returns {string} the section body (no heading)
 */
export function renderTestsBlock({ now, facts, limits }) {
  const own = `- \`${facts.checkCmd}\` · your task's check`
  const after = [
    facts.gateSuite === 'all' ? 'When you finish, Ratchet runs your check and the whole test suite. You need not.'
      : facts.gateSuite === 'selected' ? 'When you finish, Ratchet runs your check and the suite\'s tests for the files you changed. You need not.'
        : 'When you finish, Ratchet runs your check.',
    ...(facts.laterSuite ? ['The whole suite runs later, on the accepted work: not your job.'] : []),
  ]
  // The last line names the ranking file. Its path is as long as the try's directory, so it is not part of
  // the budget: `maxChars` bounds what the block says, not where the rest is.
  const pointer = facts.rankingPath === null ? [] : [`More: ${facts.rankingPath}.`]
  const fits = (lines) => lines.join('\n').length <= limits.maxChars
  if (now.length === 0) {
    const lines = ['No test protects the files of this task yet; your check is the only one.', ...after]
    while (lines.length > 1 && !fits(lines)) lines.pop()
    return [...lines, ...pointer].join('\n')
  }
  const lines = ['Run while you work (most likely to catch a mistake in what you change):', own]
  let budgetMs = limits.budgetSec * 1000
  for (const test of now) {
    if (lines.length - 1 >= limits.maxTests + 1) break
    if (Number.isFinite(test.ms) && test.ms > budgetMs) continue
    const line = `- \`${test.command}\` · ${seconds(test.ms)} · ${test.why}`
    if (!fits([...lines, line, ...after])) break
    lines.push(line)
    if (Number.isFinite(test.ms)) budgetMs -= test.ms
  }
  const kept = [...lines]
  for (const line of after) {
    if (fits([...kept, line])) kept.push(line)
  }
  return [...kept, ...pointer].join('\n')
}

/**
 * The ranking file: the uncut ranking for the task, then what the gate runs and what runs later.
 * @param {readonly object[]} ranked from `rank` with the worker's role
 * @param {{ taskId: string, checkCmd: string }} task
 * @returns {string}
 */
export function renderRankingFile(ranked, { taskId, checkCmd }) {
  const row = (test) => `| \`${test.command.replaceAll('|', '\\|')}\` | ${seconds(test.ms)} | ${test.kind} | ${test.needs.join(' ') || '-'} | ${test.stability} | ${test.why} |`
  const head = ['| command | seconds | kind | needs | stability | why |', '|---|---|---|---|---|---|']
  const section = (title, tests) => (tests.length === 0 ? [] : [`## ${title}`, '', ...head, ...tests.slice(0, RANKING_ROWS).map(row), ...(tests.length > RANKING_ROWS ? [`\nand ${tests.length - RANKING_ROWS} more`] : []), ''])
  return [
    `# Tests for task ${taskId}`,
    '',
    `Your task's check: \`${checkCmd}\`. The tests below protect the files of this task or prove its requirements, best first. This file is for you to read when you want more than the brief names; nothing reads it back.`,
    '',
    ...section('Run while you work', ranked.filter((test) => test.group === 'now')),
    ...section('The gate runs these (your sandbox may lack what they need)', ranked.filter((test) => test.group === 'gate')),
    ...section('These run later, on the accepted work', ranked.filter((test) => test.group === 'later')),
  ].join('\n')
}

/**
 * The command that runs one test (FLOW.md F11.8). A task's check, an extra check and a requirement's check
 * are their own commands; a target of the suite is the suite's command with `RATCHET_TEST_TARGETS` naming it,
 * which only a project whose suite reads that variable can run (one with `project.regression.select`, F11.7):
 * elsewhere a suite target has no narrow command (null).
 * @param {object} config
 * @param {{ id: string, command: string }} test
 * @returns {string | null}
 */
export function narrowCommand(config, test) {
  const id = parseTestId(test.id)
  if (id?.what !== 'suite') return test.command
  if ((config.project.regression.select ?? null) === null || id.name === WHOLE_SUITE) return null
  return `RATCHET_TEST_TARGETS=${shellQuote(id.name)} ${test.command}`
}

/**
 * The worker's tests block for one try, and its ranking file written into `dir` (FLOW.md F11.8).
 * @param {object} ctx
 * @param {object} task the task record
 * @param {{ dir: string }} where the try's scratch (or I/O) directory, which the worker can read
 * @returns {Promise<string | null>} the block's body, or null when workers are not told
 */
export async function workerTestsBlock(ctx, task, { dir }) {
  if (!blockOn(ctx.config)) return null
  const catalogue = await loadCatalogue(ctx)
  // A suite target is named by the command that runs it alone, or only in the ranking file when there is none.
  const ranked = rank(catalogue, { paths: scopePaths(catalogue, task.scope ?? []), requirements: task.requirements ?? [], role: 'worker', runnerHas: [] })
    .filter((test) => test.id !== `check:${task.id}:main`)
    .map((test) => ({ ...test, command: narrowCommand(ctx.config, test) ?? test.command, narrow: narrowCommand(ctx.config, test) !== null }))
  const rankingPath = `${dir}/${RANKING_FILE}`
  writeFileSync(rankingPath, renderRankingFile(ranked, { taskId: task.id, checkCmd: task.check.cmd }))
  const { regression } = ctx.config.project
  // QUALITY.md Q2: a profile whose proof is "behaviour was kept" faces the whole suite in its own gate,
  // whatever the schedule (NX-8: the block said "not your job" to a refactorer whose gate ran it).
  const deferred = regressionDeferred(ctx.config) && policyOf(task).regression !== 'gate'
  const gateSuite = !(typeof regression.cmd === 'string' && regression.cmd.trim() !== '') ? 'none' : !deferred ? 'all' : regression.select ? 'selected' : 'none'
  const { maxChars, maxTests, budgetSec } = ctx.config.tests.brief
  return renderTestsBlock({ now: ranked.filter((test) => test.group === 'now' && test.narrow), facts: { checkCmd: task.check.cmd, gateSuite, laterSuite: deferred, rankingPath }, limits: { maxChars, maxTests, budgetSec } })
}

/**
 * The reviewer's slice (FLOW.md F11.8): the tests that protect the files this try changed and that its gate
 * did not run, hidden ones included and marked. At most `SLICE_LINES` lines; null when there is nothing to say.
 * @param {object} ctx
 * @param {{ changed: readonly string[], ran: readonly string[] }} facts the candidate's changed paths and the ids
 *   of the tests its gate ran
 * @returns {Promise<string | null>}
 */
export async function reviewerTestsSlice(ctx, { changed, ran }) {
  if (!blockOn(ctx.config)) return null
  const catalogue = await loadCatalogue(ctx)
  const missing = rank(catalogue, { paths: changed, role: 'reviewer' }).filter((test) => !ran.includes(test.id)).slice(0, SLICE_LINES)
  if (missing.length === 0) return null
  return ['Tests that protect the files this change touches and that its gate did not run:', ...missing.map((test) => `- \`${test.command}\` · ${test.why}${test.hidden ? ' · hidden from the worker' : ''}`)].join('\n')
}

/**
 * The planner's slice (FLOW.md F11.8): source files of the tip that no test protects, or only weakly, the
 * weakest first. At most `SLICE_LINES` lines; null when there is nothing to say.
 * @param {object} ctx
 * @param {readonly string[]} unprotected from `tests list --unprotected-paths`
 * @returns {Promise<string | null>}
 */
export async function plannerTestsSlice(ctx, unprotected) {
  if (!blockOn(ctx.config)) return null
  const catalogue = await loadCatalogue(ctx)
  const weak = Object.entries(catalogue.byPath)
    .map(([path, ids]) => [path, Math.max(...ids.map((id) => Math.max(-1, ...catalogue.tests[id].protects.filter((entry) => entry.path === path && Number.isFinite(entry.strength)).map((entry) => entry.strength))))])
    .filter(([, strength]) => strength >= 0 && strength < 0.5)
    .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))
  const lines = [...unprotected.map((path) => `- ${path}: no test protects it`), ...weak.map(([path, strength]) => `- ${path}: protected weakly (${Math.round(strength * 100)}% of planted bugs caught)`)].slice(0, SLICE_LINES)
  if (lines.length === 0) return null
  return ['Source files that no test protects, or only weakly; a task that changes one should add or strengthen its tests first:', ...lines].join('\n')
}

/**
 * The ids of the tests a try's done gate ran (FLOW.md F11.8): the task's checks, and the suite's targets (those
 * it selected, or all of them when it ran the whole suite), from the try's receipt, `gate.json` (NX-8: it was
 * read from a `receipt.json` that nothing writes, so every target the gate ran was shown as not run).
 * @param {object} ctx
 * @param {object} task
 * @param {number} attempt
 * @returns {string[]}
 */
export function gateRanIds(ctx, task, attempt) {
  const ids = [`check:${task.id}:main`, ...(task.extraChecks ?? []).map((extra) => `check:${task.id}:${extra.id}`)]
  let receipt = null
  try {
    receipt = readReceipt(ctx, `evidence/${task.id}/${attempt}/gate.json`)
  } catch {
    receipt = null
  }
  const regression = receipt?.regression
  if (regression === undefined || ['skipped', 'deferred'].includes(regression.state)) return ids
  if (regression.selection !== undefined && !regression.selection.all) return [...ids, ...regression.selection.targets.map((target) => `suite:regression:${target}`)]
  return [...ids, 'suite:regression:*', ...Object.keys(readStats(ctx).tests).filter((id) => id.startsWith('suite:regression:'))]
}

/**
 * The planner's slice for its prompt (FLOW.md F11.8), or null; advice only, so a failure is logged.
 * @param {object} ctx
 * @returns {Promise<string | null>}
 */
export async function plannerSlice(ctx) {
  if (!blockOn(ctx.config)) return null
  try {
    return await plannerTestsSlice(ctx, await unprotectedPaths(ctx, await loadCatalogue(ctx)))
  } catch (error) {
    ctx.log('warn', `the planner's tests slice could not be made: ${error.message}`)
    return null
  }
}
