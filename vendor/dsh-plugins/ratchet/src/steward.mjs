import { approvalPolicy } from './authorization.mjs'
/**
 * The steward (QUALITY.md section Q6): supervisor code that turns measured findings into maintenance
 * tasks. It starts no agent and decides nothing about acceptance.
 *
 * - `measureHealth` runs the sensors of `health.mjs` on a commit.
 * - `findingsOf` ranks what they found: oversize files, then clone clusters.
 * - `runSteward` makes a task for the next findings, each through the contract gate with origin
 *   `steward`: a `refactorer` task when the files a finding names are protected well enough to be
 *   refactored (`protection.refactorLicence`), a `test-steward` task for a surviving mutant when they are
 *   not, and nothing at all when their protection cannot be shown.
 * - `stewardOrder` gives maintenance tasks worker time when the slot would be empty, plus a capped share.
 *
 * A finding is itself a check that fails now and passes when the problem is gone, so a maintenance task
 * needs no planner: its check is an assertion built here and kept in the sealed task record.
 */
import { fileURLToPath } from 'node:url'
import { submitTasks } from './contract.mjs'
import { CLONE_CHECK_DEFAULTS, DEFAULT_EXCLUDE, duplicatedLinesByFile, findClones, measureFiles, readSourceFiles, tokenize } from './health.mjs'
import { matchAny } from './globs.mjs'
import { MAX_PRESERVED, dispatchCandidates, transitionTask } from './ledger.mjs'
import { STALE_KILL_SET, findingStatus, isMaintenance, queuedMaintenance } from './maintenance.mjs'
import { suiteTime } from './metrics.mjs'
import { applyMutant, listMutants } from './mutate.mjs'
import { encodeSpec } from './mutantspec.mjs'
import { isTestRewrite } from './profiles.mjs'
import { measureProtection, protectingChecks, protectionOf, recordProtection, refactorLicence, taskCheckMap } from './protection.mjs'
import { changeState } from './regression.mjs'
import { measureTeeth, nextTeethTask, recordTeeth } from './teeth.mjs'

/** The assertion commands a maintenance task's check runs. */
const HEALTH_CHECK = fileURLToPath(new URL('../bin/health-check.mjs', import.meta.url))
const PROTECTION_CHECK = fileURLToPath(new URL('../bin/protection-check.mjs', import.meta.url))

/** How many files of one clone finding a task names at most. */
const MAX_CLONE_PATHS = 6
/** How many of a finding's files are measured for a licence at most. */
const MAX_LICENCE_FILES = 3
/** How much of a cluster's duplication a task must remove to pass. */
const CLONE_SHARE_TO_REMOVE = 0.8
/** How far a file's token count may exceed the pro-rata share of the line limit. */
const TOKEN_SLACK = 1.1
/** How many entries the remembered summaries keep. */
const SUMMARY_KEEP = 20
/** The bounds of a preservation plan, and the timeout of a mapped command that names none. */
const MAX_PLAN_COMMANDS = 3
const MAX_PLAN_SOURCES = 3
const PLAN_TIMEOUT_SEC = 300

/**
 * Quote one word for a POSIX shell.
 * @param {string} word
 * @returns {string}
 */
export function shellQuote(word) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`
}

/**
 * The share of maintenance among the newest ended worker attempts.
 * @param {readonly object[]} tasks every task of the ledger
 * @param {number} window how many attempts to look at
 * @returns {{ attempts: number, maintenance: number, share: number }} `share` is 0 when nothing ended yet
 */
export function maintenanceShare(tasks, window) {
  const ended = tasks
    .flatMap((task) => task.attempts.filter((attempt) => typeof attempt.endedAt === 'string' && attempt.runner !== null).map((attempt) => ({ at: attempt.endedAt, maintenance: isMaintenance(task) })))
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, window)
  const maintenance = ended.filter((attempt) => attempt.maintenance).length
  return { attempts: ended.length, maintenance, share: ended.length === 0 ? 0 : maintenance / ended.length }
}

/**
 * Give maintenance tasks their worker time (QUALITY.md Q6). With no builder task among the candidates
 * the order is unchanged: the slot would be empty. Otherwise, while the share of maintenance among the
 * newest `stewardship.shareWindow` attempts is below `stewardship.maxShare`, the first maintenance
 * candidate goes first; at or above it, maintenance candidates are left out.
 *
 * @param {object} config `ctx.config`
 * @param {readonly object[]} candidates dispatch candidates, in order
 * @param {readonly object[]} tasks every task of the ledger
 * @returns {object[]} the candidates to dispatch from, in order
 */
export function stewardOrder(config, candidates, tasks) {
  // The share is the steward's: without it a profiled task is dispatched in its place like any other.
  if (!config.stewardship.enabled) return [...candidates]
  const maintenance = candidates.filter(isMaintenance)
  if (maintenance.length === 0) return [...candidates]
  const builders = candidates.filter((task) => !isMaintenance(task))
  if (builders.length === 0) return [...candidates]
  const { maxShare, shareWindow } = config.stewardship
  if (maintenanceShare(tasks, shareWindow).share >= maxShare) return builders
  return [maintenance[0], ...builders, ...maintenance.slice(1)]
}

/**
 * Measure the health of a commit (QUALITY.md Q3).
 * @param {object} ctx
 * @param {{ commit: string, dir?: string | null }} options `dir`: where to check the commit out (default:
 *   a scratch directory under the work root, which only the holder of the supervisor lock may use)
 * @returns {Promise<{ commit: string, at: string, files: { path: string, lines: number, duplicatedLines: number }[], totals: { files: number, lines: number, duplicatedLines: number },
 *   oversize: { path: string, lines: number }[], clones: object[], texts: Map<string, string> }>} `texts`: the
 *   content of every measured file, by path
 */
export async function measureHealth(ctx, { commit, dir = null }) {
  const { health } = ctx.config
  const scratch = dir ?? ctx.paths.scratch({ purpose: 'health' })
  return ctx.git.withScratch({ commit, dir: scratch }, async (cwd) => {
    const files = readSourceFiles(cwd, { include: health.include, exclude: [...DEFAULT_EXCLUDE, ...health.exclude] })
    const measured = measureFiles(files, { mode: health.clone.mode, minLines: health.clone.minLines, minTokens: health.clone.minTokens, maxFileLines: health.maxFileLines })
    return { commit, at: ctx.clock.iso(), ...measured, texts: new Map(files.map((file) => [file.path, file.text])) }
  })
}

/**
 * The findings of a measurement, ranked: oversize files by how far they exceed the limit, then clone
 * clusters by duplicated lines.
 * @param {{ oversize: { path: string, lines: number }[], clones: object[] }} measurement
 * @returns {({ kind: 'oversize', key: string, paths: string[], lines: number } | { kind: 'clone', key: string, paths: string[], cluster: object })[]}
 */
export function findingsOf(measurement) {
  const oversize = [...measurement.oversize]
    .sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path))
    .map((file) => ({ kind: 'oversize', key: `oversize:${file.path}`, paths: [file.path], lines: file.lines }))
  const clones = [...measurement.clones]
    .sort((a, b) => b.duplicatedLines - a.duplicatedLines || a.id.localeCompare(b.id))
    .map((cluster) => ({ kind: 'clone', key: `clone:${cluster.id}`, paths: [...new Set(cluster.occurrences.map((place) => place.path))], cluster }))
  return [...oversize, ...clones]
}

/**
 * A measurement as `ratchet health` reports it (QUALITY.md Q3): the document for `--json` and the lines
 * for a person.
 * @param {Awaited<ReturnType<typeof measureHealth>>} measurement
 * @param {{ maxFileLines: number }} health `config.health`
 * @returns {{ json: { commit: string, totals: object, oversize: object[], clones: object[], findings: { kind: string, key: string, paths: string[] }[] }, lines: string[] }}
 */
export function healthReport(measurement, health) {
  const findings = findingsOf(measurement).map(({ kind, key, paths }) => ({ kind, key, paths }))
  const clones = measurement.clones.map((cluster) => ({ id: cluster.id, lines: cluster.lines, duplicatedLines: cluster.duplicatedLines, occurrences: cluster.occurrences }))
  const { totals } = measurement
  const share = totals.lines === 0 ? 0 : Math.round((totals.duplicatedLines / totals.lines) * 1000) / 10
  const largest = [...measurement.files].sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path)).slice(0, 10)
  const lines = [
    `health of ${measurement.commit}`,
    `${totals.files} source files, ${totals.lines} lines, ${totals.duplicatedLines} duplicated lines (${share}%)`,
    measurement.oversize.length === 0
      ? `no file has more than ${health.maxFileLines} lines`
      : `${measurement.oversize.length} file(s) with more than ${health.maxFileLines} lines`,
    '',
    'largest files:',
    ...largest.map((file) => `  ${String(file.lines).padStart(6)}  ${file.path}${file.lines > health.maxFileLines ? '  (over the limit)' : ''}`),
    '',
    measurement.clones.length === 0 ? 'no duplicated block was found' : 'largest duplicated blocks:',
    ...clones.slice(0, 10).map((cluster) => `  ${cluster.lines} lines x ${cluster.occurrences.length}: ${cluster.occurrences.slice(0, 4).map((place) => `${place.path}:${place.startLine}-${place.endLine}`).join(', ')}${cluster.occurrences.length > 4 ? `, and ${cluster.occurrences.length - 4} more` : ''}`),
  ]
  return { json: { commit: measurement.commit, totals, oversize: measurement.oversize, clones, findings }, lines }
}

/**
 * Whether the steward has something to do (QUALITY.md Q6): it is switched on, there is an integration
 * tip, fewer than `stewardship.maxPending` maintenance tasks are queued, and either the tip changed since
 * its last run or that run left work for a later tick.
 * @param {object} ctx
 * @param {{ state: object, tasks: readonly object[] }} options
 * @returns {boolean}
 */
export function stewardDue(ctx, { state, tasks }) {
  const { stewardship } = ctx.config
  if (stewardship.enabled !== true || state.integration === null) return false
  if (queuedMaintenance(tasks) >= stewardship.maxPending) return false
  return state.steward?.commit !== state.integration || state.steward?.more === true
}

/**
 * The task of an oversize file: move code out until the file has at most the limit of lines. The check
 * also bounds the file's tokens, in proportion, so that joining lines does not pass it.
 */
function oversizeTask(config, finding, text) {
  const [path] = finding.paths
  const limit = config.health.maxFileLines
  const tokens = tokenize(text).length
  const tokenLimit = Math.ceil((tokens * limit / finding.lines) * TOKEN_SLACK)
  return {
    title: `Split ${path} (${finding.lines} lines)`,
    goal: `${path} has ${finding.lines} lines; a source file may have at most ${limit}. Move coherent parts of it into new files beside it until it has at most ${limit} lines and about ${tokenLimit} tokens, and update every place that uses what you moved. What the code does must not change.`,
    acceptance: [`${path} has at most ${limit} lines and at most ${tokenLimit} tokens.`, 'Every existing test passes unchanged.'],
    check: { cmd: `node ${shellQuote(HEALTH_CHECK)} max-lines ${limit} --max-tokens ${tokenLimit} ${shellQuote(path)}`, timeoutSec: 60 },
    profile: 'refactorer',
    finding: { kind: finding.kind, key: finding.key, paths: [path] },
  }
}

/**
 * The task of a clone cluster over the given files: remove most of the duplication the files share. The
 * limit is measured the way the check measures (shape mode, lower thresholds), over exactly these files.
 */
function cloneTask(finding, paths, texts, { profile, scope = [], rewrites = null }) {
  const files = paths.map((path) => ({ path, text: texts.get(path) ?? '' }))
  const now = [...duplicatedLinesByFile(findClones(files, CLONE_CHECK_DEFAULTS)).values()].reduce((sum, lines) => sum + lines, 0)
  const limit = Math.max(0, now - Math.ceil(finding.cluster.duplicatedLines * CLONE_SHARE_TO_REMOVE))
  if (limit >= now) return null
  const places = finding.cluster.occurrences.filter((place) => paths.includes(place.path)).map((place) => `${place.path}:${place.startLine}-${place.endLine}`)
  return {
    title: `Remove a duplicated block (${finding.cluster.lines} lines, ${places.length} places)`,
    goal: `The same block of ${finding.cluster.lines} lines exists at ${places.join(', ')}. Keep it in one place and use it from the others. What the code does must not change.`,
    acceptance: [`${paths.join(', ')} contain at most ${limit} duplicated lines between them (${now} now).`, 'Every existing test passes unchanged.'],
    check: { cmd: `node ${shellQuote(HEALTH_CHECK)} clones --max-duplicated-lines ${limit} ${paths.map(shellQuote).join(' ')}`, timeoutSec: 60 },
    profile,
    scope,
    ...(rewrites === null ? {} : { rewrites }),
    finding: { kind: finding.kind, key: finding.key, paths },
  }
}

/** The directory globs of the protected set: where a test steward may add tests. */
function testScope(config) {
  return config.project.protected.filter((glob) => glob.endsWith('/**'))
}

/**
 * The command a new test for a source file is run by: the `stewardship.tests.map` entry that covers the
 * file, else the regression command (a test the suite does not run proves nothing). The regression command
 * only when the suite is known to take at most `stewardship.mutation.maxSuiteSeconds`, as for a protection
 * measurement (`protectingChecks`): the task's check runs it `repeat` + 2 times, and its contract gate runs in
 * the cycle's steward step, under the lock (NX-7; on a 744 s suite, about an hour per admission).
 * @param {object} config `ctx.config`
 * @param {string} path the source file
 * @param {{ suiteMs: number | null }} facts how long the full suite took at its newest run (`suiteTime`)
 * @returns {{ cmd: string, timeoutSec: number } | { problem: 'no-test-directory-is-protected' | 'no-test-command' | 'suite-too-slow' }}
 */
export function testCommandFor(config, path, { suiteMs }) {
  if (testScope(config).length === 0) return { problem: 'no-test-directory-is-protected' }
  const [group] = (config.stewardship.tests.map ?? []).filter((entry) => matchAny(entry.sources ?? [], path))
  const { regression } = config.project
  const cmd = group?.cmd ?? regression.cmd
  if (cmd.trim() === '') return { problem: 'no-test-command' }
  if (group === undefined && !(Number.isFinite(suiteMs) && suiteMs <= config.stewardship.mutation.maxSuiteSeconds * 1000)) return { problem: 'suite-too-slow' }
  return { cmd, timeoutSec: group?.timeoutSec ?? regression.timeoutSec }
}

/**
 * The task of one surviving mutant: a test that notices it.
 */
function survivorTask(config, { path, survivor, testCmd, timeoutSec }) {
  const { repeat } = config.stewardship.tests
  const { id, line, column, operator, before, after } = survivor
  const spec = encodeSpec({ mutant: { path, id, line, column: column ?? 0, operator, before, after }, cmd: testCmd, repeat, timeoutSec })
  return {
    title: `Test what ${path} does at line ${line}`,
    goal: `No test notices this bug in ${path}: ${survivor.description}. Add a test that fails when the bug is present and passes on the code as it is. Do not change ${path}.`,
    acceptance: [`A test fails when, in ${path}, "${before}" becomes "${after}" on the line "${survivor.text}".`, 'The tests pass on the unchanged code, every time they run.'],
    check: { cmd: `node ${shellQuote(PROTECTION_CHECK)} caught --spec ${spec}`, timeoutSec: (repeat + 1) * timeoutSec + 30 },
    profile: 'test-steward',
    scope: testScope(config),
    finding: { kind: 'survivor', key: `survivor:${path}:${id}`, paths: [path] },
  }
}

/**
 * Which commands run the given test files, and which source files those commands protect (QUALITY.md
 * Q11): what a rewrite of these tests has to be measured against.
 *
 * - A `stewardship.tests.map` entry whose `tests` globs match one of the files: its command, and the
 *   source files its `sources` match.
 * - An accepted task that has one of the files among its contract files: its check, and the source
 *   files its accepted change touched. A contract test was written to prove exactly that change.
 *
 * @param {object} ctx
 * @param {{ files: readonly string[], tasks: readonly object[], sources: readonly string[] }} options
 *   `sources`: the source files that exist and are not protected
 * @returns {Promise<{ cmd: string, timeoutSec: number, sources: string[] }[]>} at most three commands with
 *   at most three source files each; empty when nothing is known to connect these tests to source files
 */
export async function preservationPlan(ctx, { files, tasks, sources }) {
  const known = new Set(sources)
  const plan = new Map()
  const add = (cmd, timeoutSec, paths) => {
    const entry = plan.get(cmd) ?? { cmd, timeoutSec, sources: [] }
    for (const path of paths) if (known.has(path) && !entry.sources.includes(path)) entry.sources.push(path)
    plan.set(cmd, entry)
  }
  for (const entry of ctx.config.stewardship.tests.map ?? []) {
    if (files.some((file) => matchAny(entry.tests ?? [], file))) add(entry.cmd, entry.timeoutSec ?? PLAN_TIMEOUT_SEC, sources.filter((path) => matchAny(entry.sources ?? [], path)))
  }
  for (const task of tasks) {
    if (task.accepted === null || typeof task.accepted !== 'object' || !task.contract.files.some((file) => files.includes(file))) continue
    const changes = await ctx.git.diffTree(task.accepted.base, task.accepted.commit)
    add(task.check.cmd, task.check.timeoutSec, changes.filter((change) => change.status !== 'D').map((change) => change.path))
  }
  return [...plan.values()]
    .filter((entry) => entry.sources.length > 0)
    .slice(0, MAX_PLAN_COMMANDS)
    .map((entry) => ({ ...entry, sources: entry.sources.slice(0, MAX_PLAN_SOURCES) }))
}

/**
 * The kill set of a preservation plan: the planted bugs the commands catch now, which a rewrite of the
 * tests they run must still catch.
 * @param {object} ctx
 * @param {{ commit: string, plan: readonly { cmd: string, timeoutSec: number, sources: string[] }[], signal?: AbortSignal | null }} options
 * @returns {Promise<{ preserve: { cmd: string, timeoutSec: number, mutant: object }[], paths: string[], problem: string | null, aborted: boolean }>}
 *   `problem`: why no kill set could be made (a command that does not pass on the unchanged code, for
 *   one); `paths`: the source files that were measured
 */
export async function killSet(ctx, { commit, plan, signal = null }) {
  const { mutation } = ctx.config.stewardship
  const runs = plan.flatMap((entry) => entry.sources.map((path) => ({ ...entry, path })))
  const sample = Math.max(1, Math.ceil(mutation.sample / runs.length))
  const maxSeconds = mutation.maxSeconds / runs.length
  const preserve = []
  const paths = []
  for (const { cmd, timeoutSec, path } of runs) {
    const record = await measureProtection(ctx, { commit, path, checks: [{ cmd, timeoutSec }], sample, maxSeconds, signal })
    paths.push(path)
    if (record.aborted) return { preserve: [], paths, problem: null, aborted: true }
    if (record.state === 'undetermined') return { preserve: [], paths, problem: record.reason, aborted: false }
    for (const mutant of record.caughtMutants) preserve.push({ cmd, timeoutSec, mutant })
  }
  return { preserve: preserve.slice(0, MAX_PRESERVED), paths, problem: null, aborted: false }
}

/**
 * The kill set a rewrite is bound to (QUALITY.md Q11), from the preservation plan of its test files: for
 * the steward's own rewrite tasks and for a person's (`task add --rewrite`), the same.
 * @param {object} ctx
 * @param {{ commit: string, plan: readonly { cmd: string, timeoutSec: number, sources: string[] }[], signal?: AbortSignal | null }} options
 *   `plan`: from `preservationPlan`
 * @returns {Promise<{ preserve: { cmd: string, timeoutSec: number, mutant: object }[], paths: string[], problem: string | null, aborted: boolean }>}
 *   `problem`: why there is no kill set to bind a rewrite to: `no-test-map` (nothing is known to connect
 *   the tests to source files), `preservation-<reason>` (a measurement whose controls did not hold), or
 *   `preservation-nothing-caught` (the tests catch none of the planted bugs, so a rewrite could drop every
 *   assertion unseen)
 */
export async function rewriteKillSet(ctx, { commit, plan, signal = null }) {
  if (plan.length === 0) return { preserve: [], paths: [], problem: 'no-test-map', aborted: false }
  const kill = await killSet(ctx, { commit, plan, signal })
  if (kill.aborted || kill.problem !== null) return { ...kill, problem: kill.problem === null ? null : `preservation-${kill.problem}` }
  return kill.preserve.length === 0 ? { ...kill, problem: 'preservation-nothing-caught' } : kill
}

/**
 * The scope of a rewrite of these test files (QUALITY.md Q2): the protected globs that hold them, so that
 * the steward may add test files beside them and change nothing that is not a test.
 * @param {object} config `ctx.config`
 * @param {readonly string[]} files protected test files
 * @returns {string[]}
 */
export function rewriteScope(config, files) {
  return config.project.protected.filter((glob) => files.some((path) => matchAny([glob], path)))
}

/**
 * Withdraw the steward's test rewrites whose kill set no longer fits the code, before a worker is chosen:
 * more than half of its planted bugs no longer apply at the integration tip (the source files changed
 * since the task was made). The done gate could only call such a rewrite undetermined
 * (`preservation.mjs`), after a worker spent a try on it; withdrawn, the finding is free again and the
 * steward makes the task anew, with a kill set measured on the code as it is. Such a withdrawal does not
 * count towards giving the finding up. A person's rewrite is left to the gate, which says why.
 * @param {object} ctx
 * @param {{ tasks: readonly object[], commit: string }} options every task of the ledger; the integration tip
 * @returns {Promise<object[]>} the tasks, the withdrawn ones `superseded`
 */
export async function withdrawStaleRewrites(ctx, { tasks, commit }) {
  const rewrites = tasks.filter((task) => task.origin === 'steward' && isTestRewrite(task) && (task.preserve ?? []).length > 0 && ['proposed', 'ready'].includes(task.status))
  if (rewrites.length === 0) return [...tasks]
  const texts = new Map()
  for (const path of new Set(rewrites.flatMap((task) => task.preserve.map((entry) => entry.mutant.path)))) {
    const file = await ctx.git.readFile(commit, path)
    if (file?.data != null) texts.set(path, Buffer.isBuffer(file.data) ? file.data.toString('utf8') : String(file.data))
  }
  const applies = ({ mutant }) => {
    const text = texts.get(mutant.path)
    if (text === undefined) return false
    try {
      applyMutant(text, mutant)
      return true
    } catch {
      return false
    }
  }
  const withdrawn = new Set()
  for (const task of rewrites) {
    if (task.preserve.filter((entry) => !applies(entry)).length * 2 <= task.preserve.length) continue
    // Journaled as task.status { to: "superseded", reason: "kill-set-stale" }.
    transitionTask(ctx, task.id, 'superseded', { reason: STALE_KILL_SET })
    withdrawn.add(task.id)
  }
  return tasks.map((task) => (withdrawn.has(task.id) ? { ...task, status: 'superseded', statusReason: STALE_KILL_SET } : task))
}

/**
 * Withdraw the survivor tasks whose mutant no longer exists in the file: the line was changed, so there
 * is nothing left to catch, and the task's check could only be undetermined.
 * @returns {string[]} ids of the withdrawn tasks
 */
function withdrawStaleSurvivors(ctx, tasks, texts) {
  const withdrawn = []
  for (const task of tasks) {
    if (task.finding?.kind !== 'survivor' || !['proposed', 'ready'].includes(task.status)) continue
    const [path] = task.finding.paths
    const text = texts.get(path)
    const id = task.finding.key.slice(`survivor:${path}:`.length)
    if (text !== undefined && listMutants(text, { path }).some((mutant) => mutant.id === id)) continue
    transitionTask(ctx, task.id, 'superseded', { reason: 'finding-gone' })
    withdrawn.push(task.id)
  }
  return withdrawn
}

/**
 * One run of the steward (QUALITY.md Q6).
 *
 * @param {object} ctx
 * @param {{ state: object, tasks: readonly object[], signal?: AbortSignal | null }} options
 * @returns {Promise<{ ran: boolean, commit: string | null, minted: { taskId: string, key: string, admitted: boolean, result: string }[], skipped: { key: string, reason: string }[], withdrawn: string[], measured: string[], more: boolean }>}
 *   `minted`: the tasks made, with the contract gate's answer; `skipped`: findings no task was made for,
 *   with the reason; `measured`: files whose protection was measured in this run; `more`: whether a
 *   later tick should run the steward again on the same tip
 */
export async function runSteward(ctx, { state, tasks, signal = null }) {
  const { stewardship } = ctx.config
  const commit = state.integration
  if (!stewardDue(ctx, { state, tasks })) return { ran: false, commit, minted: [], skipped: [], withdrawn: [], measured: [], more: false }

  const health = await measureHealth(ctx, { commit })
  const findings = findingsOf(health)
  changeState(ctx, state, (current) => {
    current.health = {
      commit, at: health.at, totals: health.totals,
      oversize: health.oversize.slice(0, SUMMARY_KEEP),
      clones: health.clones.slice(0, SUMMARY_KEEP).map((cluster) => ({ id: cluster.id, lines: cluster.lines, occurrences: cluster.occurrences.length, duplicatedLines: cluster.duplicatedLines })),
    }
  })
  ctx.journal.append('health.measured', { commit, files: health.totals.files, lines: health.totals.lines, duplicatedLines: health.totals.duplicatedLines, oversize: health.oversize.length, clones: health.clones.length })

  let ledger = [...tasks]
  const withdrawn = withdrawStaleSurvivors(ctx, ledger, health.texts)
  ledger = ledger.map((task) => (withdrawn.includes(task.id) ? { ...task, status: 'superseded' } : task))

  const isProtected = (path) => matchAny(ctx.config.project.protected, path)
  const taskChecks = await taskCheckMap(ctx, { tasks: ledger })
  const suiteMs = suiteTime(ctx.journal.read()).lastMs
  const minted = []
  const skipped = []
  const measured = []
  let more = false
  const pending = () => queuedMaintenance(ledger)
  const skip = (key, reason) => skipped.push({ key, reason })

  /** Run a task input through the contract gate and remember the answer. */
  const mint = async (input) => {
    if (findingStatus(ledger, input.finding.key) !== 'free') return false
    const [result] = await submitTasks(ctx, [input], { origin: 'steward', signal })
    minted.push({ taskId: result.taskId, key: input.finding.key, admitted: result.admitted, result: result.result })
    ledger.push(result.task)
    ctx.journal.append('steward.task', { taskId: result.taskId, kind: input.finding.kind, key: input.finding.key, profile: input.profile, admitted: result.admitted, result: result.result })
    return true
  }

  /** The protection record of a file at this commit; measured at most once per run. */
  const protection = async (path) => {
    const blob = (await ctx.git.ok(['rev-parse', `${commit}:${path}`])).trim()
    const known = protectionOf(state, { path, blob })
    const testsAdded = ledger.some((task) => task.finding?.kind === 'survivor' && task.finding.paths[0] === path && task.accepted !== null && known !== null && String(task.accepted.at) > String(known.at))
    if (known !== null && !testsAdded) return known
    if (measured.length > 0) {
      more = true
      return 'later'
    }
    const checks = protectingChecks(ctx.config, { path, taskChecks, suiteMs })
    const record = await measureProtection(ctx, { commit, path, checks, signal })
    measured.push(path)
    recordProtection(ctx, state, record)
    if (!record.aborted) return record
    more = true
    return 'later'
  }

  for (const finding of findings) {
    if (pending() >= stewardship.maxPending) {
      more = more || findings.some((other) => findingStatus(ledger, other.key) === 'free')
      break
    }
    const status = findingStatus(ledger, finding.key)
    if (status !== 'free') {
      if (status === 'given-up') skip(finding.key, 'given-up')
      continue
    }
    const inTests = finding.paths.filter(isProtected)
    const inSource = finding.paths.filter((path) => !isProtected(path))

    // A finding that lies in protected test files only: the test steward's, under proof and review
    // (QUALITY.md Q11). The task is bound to the planted bugs those tests catch now.
    if (inSource.length === 0) {
      const refusal = finding.kind !== 'clone' ? 'oversize-test-file'
        : !stewardship.tests.enabled ? 'tests-disabled'
          : approvalPolicy(ctx.config, 'tests') !== 'reviewer' ? 'test-rewrite-needs-a-person'
            : ctx.config.roles.verifier === null || ctx.config.verification.mode === 'off' ? 'no-reviewer'
              : null
      if (refusal !== null) {
        skip(finding.key, refusal)
        continue
      }
      const paths = inTests.slice(0, MAX_CLONE_PATHS)
      const plan = await preservationPlan(ctx, { files: paths, tasks: ledger, sources: [...health.texts.keys()].filter((path) => !isProtected(path)) })
      if (plan.length === 0) {
        skip(finding.key, 'no-test-map')
        continue
      }
      if (measured.length > 0) {
        more = true
        continue
      }
      const kill = await rewriteKillSet(ctx, { commit, plan, signal })
      measured.push(...kill.paths)
      if (kill.aborted) {
        more = true
        continue
      }
      if (kill.problem !== null) {
        skip(finding.key, kill.problem)
        continue
      }
      const input = cloneTask(finding, paths, health.texts, { profile: 'test-steward', scope: rewriteScope(ctx.config, paths), rewrites: paths })
      if (input === null) skip(finding.key, 'nothing-to-remove')
      else await mint({ ...input, preserve: kill.preserve })
      continue
    }
    if (finding.kind === 'clone' && inSource.length < 2) {
      skip(finding.key, 'one-copy-in-source')
      continue
    }
    if (!stewardship.refactor.enabled) {
      skip(finding.key, 'refactor-disabled')
      continue
    }
    const paths = (finding.kind === 'clone' ? inSource : finding.paths).slice(0, MAX_CLONE_PATHS)

    // The licence: every file the refactoring would change must be shown to be protected.
    let verdict = 'licensed'
    for (const path of paths.slice(0, MAX_LICENCE_FILES)) {
      const record = await protection(path)
      if (record === 'later') {
        verdict = 'later'
        break
      }
      const licence = refactorLicence(ctx.config, record)
      if (licence.ok) continue
      verdict = licence.reason
      if (licence.reason === 'below-threshold' && stewardship.tests.enabled) {
        const tests = testCommandFor(ctx.config, path, { suiteMs })
        if (tests.problem !== undefined) {
          skip(finding.key, tests.problem)
        } else {
          let made = false
          for (const survivor of record.survivors) {
            if (pending() >= stewardship.maxPending) break
            if (await mint(survivorTask(ctx.config, { path, survivor, testCmd: tests.cmd, timeoutSec: tests.timeoutSec }))) {
              made = true
              break
            }
          }
          if (!made) skip(finding.key, 'waiting-for-tests')
        }
      } else {
        skip(finding.key, `protection-${licence.reason}`)
      }
      break
    }
    if (verdict !== 'licensed') continue

    const input = finding.kind === 'oversize'
      ? oversizeTask(ctx.config, finding, health.texts.get(finding.paths[0]) ?? '')
      : cloneTask(finding, paths, health.texts, { profile: 'refactorer' })
    if (input === null) skip(finding.key, 'nothing-to-remove')
    else await mint(input)
  }

  // QUALITY.md Q13: in idle time, ask whether the newest accepted change's own check has teeth.
  let teeth = null
  if (stewardship.tests.enabled && measured.length === 0 && dispatchCandidates(ledger, ctx).length === 0) {
    const candidate = nextTeethTask(ledger, state)
    if (candidate !== null) {
      const result = await measureTeeth(ctx, { task: candidate, isSource: (path) => health.texts.has(path) && !isProtected(path), signal })
      measured.push(...result.record.files)
      if (result.aborted) {
        more = true
      } else {
        recordTeeth(ctx, state, candidate.id, result.record)
        teeth = { taskId: candidate.id, state: result.record.state, score: result.record.score }
        for (const { path, survivor } of result.survivors) {
          if (pending() >= stewardship.maxPending) break
          const text = health.texts.get(path)
          const tests = testCommandFor(ctx.config, path, { suiteMs })
          // A survivor found at the accepted commit is work only while the tip still has that line.
          if (tests.problem !== undefined || text === undefined || !listMutants(text, { path }).some((mutant) => mutant.id === survivor.id)) continue
          if (await mint(survivorTask(ctx.config, { path, survivor, testCmd: tests.cmd, timeoutSec: tests.timeoutSec }))) break
        }
        more = more || nextTeethTask(ledger, state) !== null
      }
    }
  }

  changeState(ctx, state, (current) => {
    current.steward = { commit, at: ctx.clock.iso(), more, skipped: skipped.slice(0, SUMMARY_KEEP) }
  })
  ctx.journal.append('steward.result', { commit, findings: findings.length, minted: minted.map((entry) => entry.taskId), skipped: skipped.length, withdrawn, measured, more, ...(teeth === null ? {} : { teeth }) })
  return { ran: true, commit, minted, skipped, withdrawn, measured, more, teeth }
}
