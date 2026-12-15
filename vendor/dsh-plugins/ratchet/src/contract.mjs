import { isObject } from './records.mjs'
import { migrationCandidatePaths, validateTestMigrations } from './test-migration.mjs'
import { approvalPolicy, projectAuthorized } from './authorization.mjs'
import { discoveryTaskProblems } from './discovery.mjs'
import { missionProblems } from './mission.mjs'
import { areaAdmissionProblems } from './areas.mjs'
/**
 * The contract gate of DESIGN.md section 7.1 (admission), contract commits, the contract base of an
 * attempt (section 6.3 step 2) and the re-admission at attempt start (section 6.3 step 3).
 *
 * A task is admitted only if its check fails on the current baseline: a check that already passes is
 * rejected, which keeps out checks that cannot fail. The gate runs when a task is created or imported
 * (`submitTasks`) and when it is approved (`approveTask`). A task it refuses is stored as `rejected`
 * with one of these reasons in `statusReason`:
 *
 * `invalid`, `dependency-rejected`, `dependency-superseded`, `contract-modifies-existing`,
 * `contract-file-missing`, `contract-missing`, `check-unprotected`, `check-passes-on-baseline`,
 * `check-undetermined`, `metric-undetermined`, `metric-unprotected`, `metric-unreachable`.
 *
 * `dependency-<status>` is given to planned and audit tasks only (sections 6.2 and 7.7). A human's task
 * whose dependency was rejected or withdrawn is admitted like any other; it becomes `ready`, and the
 * dependency sweep (`ledger.settleDeadDependencies`) blocks it with an escalation.
 *
 * Admission evidence (the output of setup, of the failing check and of the metric) is kept as attempt 0
 * of the task: `evidence/<taskId>/0/`.
 *
 * A check an agent chose (a planned task's) runs with its timeout bounded by `config.boundedTimeout`
 * (`plan.timeoutSec`), here and at re-admission. After the gate's commands ran, the integrity manifest
 * is verified before the verdict is recorded (section 9.6).
 */
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { mergeTreeAppending } from './append-only.mjs'
import { boundedTimeout, hasCommand } from './config.mjs'
import { RatchetError, isRatchetError } from './errors.mjs'
import { assertSealed, openEscalation, openEscalations, resolveEscalation, taskEscalation } from './escalations.mjs'
import { runArgv } from './exec.mjs'
import { fileType, readFileLimited, writeJson } from './fsx.mjs'
import { referenceOf, runChecks, runSetup } from './gate-checks.mjs'
import { matchAny } from './globs.mjs'
import { DEFAULT_EXCLUDE } from './health.mjs'
import { fullSuiteProblem, lintTask, lintText, pathsInProse } from './lint.mjs'
import { pathSpellings } from './monitor.mjs'
import {
  addFlags, admissionProblems, allocateTaskId, contractRef, createTask, dependencyState, effectiveProtected, indexTasks, integrationRef,
  isTaskId, loadTask, loadTasks, repoPathProblem, taskExists, transitionTask, updateTask,
} from './ledger.mjs'
import { lookPlan, measureMetric, prepareMetricCheckout } from './metricgate.mjs'
import { policyOf, profileOf, rewritesTests, writableProtected } from './profiles.mjs'
import { changeState, runStep, stepReceipt } from './regression.mjs'
import { brokenImports, stepOutput } from './sizing.mjs'
import { preservationPlan, rewriteKillSet } from './steward.mjs'
import { agentPathProblem } from './structured.mjs'

/** Characters that make a word of a command something other than a literal path (FLOW.md F15.3). */
const NOT_LITERAL = /[*?[\]{}$`~=<>|&;()'"\\]/

/**
 * The literal repository paths a check command names (FLOW.md F15.3): its words that look like a file
 * (a name with an extension) and hold nothing a shell would expand or that would make them an option, an
 * assignment or a redirection. A glob, a variable or a quoted word is never one: what cannot be resolved
 * without running the command is left to run as before.
 * @param {string} cmd
 * @returns {string[]} repository-relative paths, each once, in order
 */
export function checkPathWords(cmd) {
  const out = []
  for (const raw of String(cmd).split(/\s+/)) {
    if (raw === '' || raw.startsWith('-') || NOT_LITERAL.test(raw)) continue
    const path = raw.replace(/^\.\//, '')
    if (!/\/|^[^/]+\.[A-Za-z0-9]+$/.test(path) || !/\.[A-Za-z0-9]+$/.test(path)) continue
    if (repoPathProblem(path) !== null || out.includes(path)) continue
    out.push(path)
  }
  return out
}

/**
 * FLOW.md F15.3: the protected files the check names that are missing from a checkout of the task's base
 * (the integration tip plus its contract files), looked at after project.setup ran in it, so a file setup
 * makes is never missing. No worker of this task may write them, so such a check can never pass: a file the
 * task's profile lets its worker add (QUALITY.md Q2, a test steward's new test) is not one of them, as in
 * rule 4b.
 * @param {object} task
 * @param {{ cwd: string, protectedSet: { matches(path: string): boolean } }} options
 * @returns {string[]}
 */
function missingCheckFiles(task, { cwd, protectedSet }) {
  const present = (path) => fileType(join(cwd, ...path.split('/'))) !== null
  const mayWrite = writableProtected(task, present)
  return checkPathWords(task.check?.cmd ?? '').filter((path) => protectedSet.matches(path) && !mayWrite(path) && !present(path))
}

/**
 * Hold a task whose check names files that exist nowhere (FLOW.md F15.3): `blocked` with reason
 * `check-missing`, the paths on the task (`checkMissing`), and one escalation. No try is spent.
 * @param {object} ctx
 * @param {string} id
 * @param {{ paths: string[], attempt?: number | null, signal?: AbortSignal | null }} options
 * @returns {Promise<object>} the task as written
 */
async function holdForMissingCheck(ctx, id, { paths, attempt = null, signal = null }) {
  const task = transitionTask(ctx, id, 'blocked', {
    reason: 'check-missing',
    change: (stored) => {
      stored.checkMissing = { paths, at: ctx.clock.iso() }
    },
  })
  await openEscalation(ctx, { ...taskEscalation({ kind: 'check-missing', task, attempt, detail: `the check names ${paths.join(', ')}, which exists nowhere`, paths }), signal })
  return task
}

/**
 * Release a task held as `check-missing` (FLOW.md F15.3): `ready` again, its escalation answered.
 * @param {object} ctx
 * @param {string} id
 * @param {{ by: 'check-found' | 'human', answer: string }} options
 * @returns {object} the task as written
 */
export function releaseMissingCheck(ctx, id, { by, answer }) {
  const task = transitionTask(ctx, id, 'ready', {
    by,
    reason: 'check-found',
    change: (stored) => {
      delete stored.checkMissing
    },
  })
  for (const escalation of openEscalations(ctx, { kind: 'check-missing', taskId: id })) resolveEscalation(ctx, escalation.id, { answer, by: 'ratchet' })
  return task
}

/**
 * The tick's sweep (FLOW.md F15.3): a task held as `check-missing` is released once every file it waited
 * for is on the integration tip (a sync or an accepted task brought it). Looked at in the tree only; the
 * next try's re-admission looks again after setup.
 * @param {object} ctx
 * @param {{ tip: string | null, tasks: readonly object[] }} facts
 * @returns {Promise<string[]>} the tasks released
 */
export async function releaseFoundChecks(ctx, { tip, tasks }) {
  if (tip === null) return []
  const released = []
  for (const task of tasks) {
    if (task.status !== 'blocked' || task.statusReason !== 'check-missing') continue
    const paths = task.checkMissing?.paths ?? []
    if (paths.length === 0) continue
    const present = await treeEntriesAt(ctx, tip, paths)
    if (!paths.every((path) => present.get(path)?.type === 'blob')) continue
    releaseMissingCheck(ctx, task.id, { by: 'check-found', answer: `${paths.join(', ')} ${paths.length === 1 ? 'is' : 'are'} on the integration branch now (${tip}); the task is ready again.` })
    ctx.journal.append('check.found', { taskId: task.id, paths, commit: tip })
    released.push(task.id)
  }
  return released
}

/**
 * FLOW.md F25.3: of the paths a task held as `check-missing` waits for, those still nowhere: neither on the
 * integration tip nor among the task's contract files. Looked at in the trees only, as the sweep does.
 * @param {object} ctx
 * @param {object} task
 * @param {readonly string[]} paths
 * @returns {Promise<string[]>}
 */
async function stillMissing(ctx, task, paths) {
  if (paths.length === 0) return []
  const onTip = await treeEntriesAt(ctx, await integrationTip(ctx), paths)
  let inContract = new Map()
  if (task.contract.commit !== null && task.contract.files.length > 0) {
    try {
      inContract = await treeEntriesAt(ctx, task.contract.commit, paths)
    } catch (error) {
      // A contract commit git cannot read holds no file.
      if (!isRatchetError(error, 'E_GIT')) throw error
    }
  }
  return paths.filter((path) => onTip.get(path)?.type !== 'blob' && !(task.contract.files.includes(path) && inContract.get(path)?.type === 'blob'))
}

/**
 * FLOW.md F25.3: refuse to return a task held as `check-missing` to `ready` while the files its check names are
 * still nowhere. A task's check cannot be edited, so such a retry changes nothing the check reads, and the next
 * try is held again. A task held for another reason, or whose files have arrived, passes.
 * @param {object} ctx
 * @param {object} task
 * @param {{ command: string, paths?: readonly string[] | null, escalationId?: string | null }} retry `command`: the
 *   command as the person typed it, for the message; `paths`: what the question named (default: the task's)
 * @returns {Promise<void>}
 * @throws {RatchetError} `E_PRECONDITION_CHECK_MISSING` (exit 3), before anything is changed
 */
export async function refuseRetryWithoutCheck(ctx, task, { command, paths = null, escalationId = null }) {
  if (task.status !== 'blocked' || task.statusReason !== 'check-missing') return
  const missing = await stillMissing(ctx, task, paths ?? task.checkMissing?.paths ?? [])
  if (missing.length === 0) return
  const files = missing.join(', ')
  const supersede = escalationId === null ? '' : `, or ratchet decide ${escalationId} "<why>" --supersede`
  throw new RatchetError(
    'E_PRECONDITION_CHECK_MISSING',
    `${command} would return task ${task.id} to ready with its check unchanged: the check (${task.check.cmd}) still names ${files}, which ${missing.length === 1 ? 'is' : 'are'} neither on the integration branch nor among the task's contract files, so its next try would be held again; a task's check cannot be edited. Nothing was changed. What works: give the task the file with "ratchet task contract ${task.id} --contract-ref <commit>" (a commit, not on the integration branch, that adds it), or commit it on ${ctx.config.mainBranch} and run "ratchet sync"; either releases the task by itself. If the check should run another file, withdraw the task (ratchet task reject ${task.id}${supersede}) and add a replacement with the new check (ratchet task add ... --check "<command>").`,
    { taskId: task.id, paths: missing },
  )
}

/** Every reason the contract gate gives for refusing a task, besides `dependency-<status>`. */
export const REJECTION_REASONS = Object.freeze([
  'invalid', 'contract-modifies-existing', 'contract-file-missing', 'contract-missing', 'check-unprotected', 'check-passes-on-baseline',
  'check-undetermined', 'metric-undetermined', 'metric-unprotected', 'metric-unreachable', 'check-broken-import', 'contract-preflight-failed',
  'no-regression-command', 'lint', 'no-reviewer', 'no-kill-set',
])

/** How much of a contract file the task lint reads. */
const MAX_LINT_FILE_BYTES = 1_000_000

const REGULAR_FILE_MODES = Object.freeze(['100644', '100755'])
const LS_TREE_CHUNK = 200

/**
 * The integration tip, read from the integration branch.
 * @param {object} ctx
 * @returns {Promise<string>}
 * @throws {RatchetError} `E_PRECONDITION_NO_INTEGRATION` (exit 3) when the branch does not exist
 */
export async function integrationTip(ctx) {
  const ref = integrationRef(ctx.config)
  const tip = await ctx.git.resolveRef(ref)
  if (tip === null) throw new RatchetError('E_PRECONDITION_NO_INTEGRATION', `the integration branch ${ctx.config.integrationBranch} does not exist; run "ratchet init"`, { ref })
  return tip
}

/**
 * A path and each of its parent directories, shortest first.
 * @param {string} path
 * @returns {string[]}
 */
function withParents(path) {
  const segments = path.split('/')
  return segments.map((_, index) => segments.slice(0, index + 1).join('/'))
}

/**
 * The tree entries at exactly the given paths of a commit (files, links and directories), for the paths
 * that exist.
 * @param {object} ctx
 * @param {string} rev
 * @param {readonly string[]} paths
 * @returns {Promise<Map<string, { mode: string, type: string, sha: string }>>}
 */
export async function treeEntriesAt(ctx, rev, paths) {
  const wanted = new Set(paths)
  const found = new Map()
  const list = [...wanted]
  for (let at = 0; at < list.length; at += LS_TREE_CHUNK) {
    const out = await ctx.git.ok(['ls-tree', '-t', '-z', '--full-tree', rev, '--', ...list.slice(at, at + LS_TREE_CHUNK)])
    for (const record of out.split('\0')) {
      if (record === '') continue
      const tab = record.indexOf('\t')
      const path = record.slice(tab + 1)
      if (!wanted.has(path)) continue
      const [mode, type, sha] = record.slice(0, tab).split(' ')
      found.set(path, { mode, type, sha })
    }
  }
  return found
}

/**
 * The contract of `task add --contract-ref`: the files a commit adds relative to the integration tip,
 * copied into a new commit that holds exactly those files.
 *
 * @param {object} ctx
 * @param {{ ref: string, base?: string | null }} options `ref`: the commit that carries the contract
 *   files; `base`: what "added" is relative to (default: the integration tip)
 * @returns {Promise<{ commit: string, files: string[] }>} for the task's `contract` field. Only regular
 *   files count, and never one under `limits.forbiddenPaths`
 * @throws {RatchetError} `E_NOT_FOUND_REF` when `ref` names no commit, `E_USAGE_CONTRACT_REF` when it adds
 *   no regular file (both exit 3)
 */
export async function contractFromRef(ctx, { ref, base = null }) {
  const source = await ctx.git.resolveCommit(ref)
  if (source === null) throw new RatchetError('E_NOT_FOUND_REF', `--contract-ref: ${JSON.stringify(ref)} does not name a commit`, { ref })
  const tip = base ?? await integrationTip(ctx)
  const files = (await ctx.git.diffTree(tip, source))
    .filter((change) => change.status === 'A' && REGULAR_FILE_MODES.includes(change.newMode) && repoPathProblem(change.path) === null)
    .filter((change) => !matchAny(ctx.config.limits.forbiddenPaths, change.path))
    .map((change) => change.path)
    .sort()
  if (files.length === 0) {
    throw new RatchetError('E_USAGE_CONTRACT_REF', `--contract-ref: ${ref} adds no file relative to the integration branch`, { ref, base: tip })
  }
  const { commit } = await ctx.git.buildCommit({ base: null, parents: [], take: [{ from: source, paths: files }], message: `ratchet: contract files from ${source}` })
  return { commit, files }
}

/**
 * FLOW.md F15.4: when the integration branch was moved from `from` to `to` by commits that only add files
 * under `project.protected` (test files seeded by hand), what they add; else null. For the integrity halt's
 * text, which then names `--contract-ref`, the supported way to give tasks their test files.
 * @param {object} ctx
 * @param {{ from: string | null, to: string | null }} move
 * @returns {Promise<{ commits: string[], files: string[] } | null>}
 */
export async function protectedFilesOnly(ctx, { from, to }) {
  if (typeof from !== 'string' || typeof to !== 'string' || from === to) return null
  try {
    if (!(await ctx.git.isAncestor(from, to))) return null
    const commits = (await ctx.git.ok(['rev-list', '--first-parent', to, `^${from}`])).split('\n').filter(Boolean).reverse()
    if (commits.length === 0 || commits.length > 20) return null
    const files = []
    for (const commit of commits) {
      const parent = (await ctx.git.run(['rev-parse', '--verify', '--quiet', `${commit}^1`])).stdout.trim()
      if (parent === '') return null
      const changes = await ctx.git.diffTree(parent, commit)
      if (changes.length === 0 || !changes.every((change) => change.status === 'A' && matchAny(ctx.config.project.protected, change.path))) return null
      files.push(...changes.map((change) => change.path))
    }
    return { commits, files }
  } catch {
    return null
  }
}

/** Statuses of a task that may be given its contract (FLOW.md F15.4): none that is running or settled. */
const CONTRACT_STATUSES = Object.freeze(['proposed', 'ready', 'blocked', 'failed'])

/**
 * `ratchet task contract <id> --contract-ref REF` (FLOW.md F15.4): give a task that has no contract files the
 * files a commit adds relative to the integration tip, as `task add --contract-ref` does for a new task. The
 * contract gate judges the task with them first, and nothing is recorded unless it admits. The files then wait
 * in the task's contract commit (`ratchet/contract/<id>`): an attempt starts from them on its contract base,
 * and they reach the integration branch only when the task is accepted. A task held as `check-missing` is
 * released. The caller holds the supervisor lock.
 * @param {object} ctx
 * @param {string} id
 * @param {{ ref: string, by?: string, signal?: AbortSignal | null }} options
 * @returns {Promise<{ task: object, commit: string, files: string[] }>}
 * @throws {RatchetError} `E_NOT_FOUND_TASK`; `E_TRANSITION` for a task that is running or settled;
 *   `E_USAGE_CONTRACT` for a task that has contract files already, or when the gate refuses; the errors of
 *   `contractFromRef`
 */
export async function giveContract(ctx, id, { ref, by = 'human', signal = null }) {
  const task = loadTask(ctx, id)
  if (!CONTRACT_STATUSES.includes(task.status)) {
    throw new RatchetError('E_TRANSITION', `task ${id} is ${task.status}; a contract is given only to a task that is ${CONTRACT_STATUSES.join(', ')}`, { taskId: id, from: task.status })
  }
  if (task.contract.files.length > 0) {
    throw new RatchetError('E_USAGE_CONTRACT', `task ${id} has contract files already (${task.contract.files.join(', ')}); withdraw it and add a new task with --contract-ref`, { taskId: id })
  }
  const contract = await contractFromRef(ctx, { ref })
  const verdict = await evaluateContract(ctx, { ...task, contract }, { problems: [], unprotected: false, tasks: loadTasks(ctx), signal })
  ctx.journal.append('task.contract', { taskId: id, result: verdict.result, given: contract.files, ...(verdict.detail ? { detail: verdict.detail } : {}), ...(verdict.missing ? { missing: verdict.missing } : {}) })
  if (verdict.result !== 'admitted' || verdict.missing !== undefined) {
    const why = verdict.missing !== undefined ? `its check still names ${verdict.missing.join(', ')}, which these files do not hold` : `${verdict.result}: ${verdict.detail}`
    throw new RatchetError('E_USAGE_CONTRACT', `the contract gate refuses task ${id} with the files of ${ref}: ${why}`, { taskId: id, result: verdict.result })
  }
  let stored = updateTask(ctx, id, (record) => {
    record.contract = { commit: contract.commit, files: contract.files }
  })
  const pinned = await ensureContractRef(ctx, stored)
  if (pinned !== null && pinned !== stored.contract.commit) {
    stored = updateTask(ctx, id, (record) => {
      record.contract.commit = pinned
    })
  }
  if (verdict.flags.length > 0) stored = addFlags(ctx, id, verdict.flags)
  ctx.journal.append('task.contract.given', { taskId: id, commit: stored.contract.commit, files: contract.files, by })
  if (stored.status === 'blocked' && stored.statusReason === 'check-missing') {
    stored = releaseMissingCheck(ctx, id, { by: 'human', answer: `Task ${id} was given its test files (${contract.files.join(', ')}); it is ready again.` })
  }
  return { task: stored, commit: stored.contract.commit, files: contract.files }
}

/**
 * One listed contract file, read from the planner's directory.
 * @param {object} ctx
 * @param {string} dir the planner's directory
 * @param {string} path a path that passed the rule for agent-supplied paths
 * @returns {string | { content: Buffer, mode: string }} why the file is left out, or its content and mode
 */
function readPlannedFile(ctx, dir, path) {
  const viaLink = withParents(path).slice(0, -1).find((parent) => fileType(join(dir, ...parent.split('/'))) !== 'dir')
  if (viaLink !== undefined) return `${viaLink} is not a directory of the planner's checkout`
  const file = join(dir, ...path.split('/'))
  if (fileType(file) !== 'file') return 'not a regular file in the planner\'s directory'
  const read = readFileLimited(file, ctx.config.limits.maxFileBytes)
  if (read === null) return 'not a regular file in the planner\'s directory'
  if (read.truncated) return `larger than limits.maxFileBytes (${ctx.config.limits.maxFileBytes})`
  return { content: read.data, mode: statSync(file).mode & 0o111 ? '100755' : '100644' }
}

/**
 * The contract of a planned task: a new commit that holds exactly the listed files, read from the
 * planner's directory. A path that is not a usable repository path, breaks the rule for agent-supplied
 * paths (section 3), is not a regular file, is reached through a symbolic link, is larger than
 * `limits.maxFileBytes` or cannot be read is left out of the commit and named in `skipped`; the contract
 * gate then refuses the task, because the path is listed and missing. Nothing the planner left in its
 * directory makes this throw.
 *
 * @param {object} ctx
 * @param {{ dir: string, files: readonly string[] }} options `dir`: the planner's directory; `files`:
 *   the task's `contractFiles`
 * @returns {Promise<{ commit: string | null, files: string[], skipped: { path: string, reason: string }[] }>}
 *   `commit` is null only when no file was listed; `files` is the list as given
 */
export async function contractFromDirectory(ctx, { dir, files }) {
  if (!Array.isArray(files) || files.length === 0) return { commit: null, files: [], skipped: [] }
  const contents = {}
  const skipped = []
  for (const path of new Set(files)) {
    const skip = (reason) => skipped.push({ path, reason })
    const problem = repoPathProblem(path) ?? agentPathProblem(path, { checkout: dir })
    if (problem !== null) {
      skip(problem)
      continue
    }
    let read
    try {
      read = readPlannedFile(ctx, dir, path)
    } catch (error) {
      // A file system error (or a file that changed while it was read) is the planner's doing.
      if (typeof error?.code !== 'string') throw error
      read = `cannot be read in the planner's directory (${error.code})`
    }
    if (typeof read === 'string') {
      skip(read)
      continue
    }
    contents[path] = read
  }
  const { commit } = await ctx.git.buildCommit({ base: null, parents: [], files: contents, message: 'ratchet: contract files of a planned task' })
  return { commit, files: [...files], skipped }
}

/**
 * Point `ratchet/contract/<id>` at a task's contract commit (section 2). Nothing happens for a task
 * without contract files.
 * @param {object} ctx
 * @param {object} task
 * @returns {Promise<string | null>} the commit the branch now names, or null
 */
export async function ensureContractRef(ctx, task) {
  if (task.contract.files.length === 0 || task.contract.commit === null) return null
  const commit = await ctx.git.resolveCommit(task.contract.commit)
  if (commit === null) return null
  const ref = contractRef(task.id)
  for (let tries = 0; tries < 3; tries += 1) {
    const current = await ctx.git.resolveRef(ref)
    if (current === commit) return commit
    if ((await ctx.git.updateRef(ref, commit, current, { message: 'ratchet: contract' })).ok) return commit
  }
  throw new RatchetError('E_GIT_REF_MOVED', `${ref} keeps changing`, { ref })
}

/**
 * How a task's contract files sit relative to a commit: which already exist there, and which collide.
 * @param {object} ctx
 * @param {{ files: readonly string[], contractCommit: string | null, at: string }} options
 * @returns {Promise<{ existing: string[], colliding: string[], missing: string[], entries: Map<string, object> }>}
 *   `existing`: paths present at `at` in any form, or lying below a file of `at`; `colliding`: those of
 *   them whose content at `at` is not the contract's; `missing`: paths that are not a regular file in the
 *   contract commit; `entries`: the contract commit's entries
 */
async function contractAgainst(ctx, { files, contractCommit, at }) {
  const entries = contractCommit === null ? new Map() : await treeEntriesAt(ctx, contractCommit, files)
  const missing = files.filter((path) => !REGULAR_FILE_MODES.includes(entries.get(path)?.mode))
  const here = await treeEntriesAt(ctx, at, files.flatMap(withParents))
  const existing = []
  const colliding = []
  for (const path of files) {
    const same = here.get(path)
    const blockedBy = withParents(path).slice(0, -1).find((parent) => here.has(parent) && here.get(parent).type !== 'tree')
    if (same === undefined && blockedBy === undefined) continue
    existing.push(path)
    const wanted = entries.get(path)
    if (blockedBy !== undefined || wanted === undefined || same.sha !== wanted.sha || same.mode !== wanted.mode) colliding.push(path)
  }
  return { existing, colliding, missing, entries }
}

/**
 * Build the contract base `CB` of an attempt (section 6.3 step 2): the tree of the integration tip `B`
 * plus the task's contract files taken from its contract commit, committed with parent `B`. `CB` is `B`
 * itself when the task has no contract files, or when `B` already holds them unchanged.
 *
 * @param {object} ctx
 * @param {{ task: object, base: string }} options `base`: `B`
 * @returns {Promise<{ conflict: false, commit: string, tree: string, created: boolean } | { conflict: true, paths: string[], detail: string }>}
 *   `conflict: true` is the outcome `contract-conflict`: a contract path exists at `B` with different
 *   content (or cannot be placed there)
 * @throws {RatchetError} `E_GIT_CONTRACT_MISSING` when the contract commit or one of its files is gone
 *   (an `infra` outcome with cause `git`); `E_GIT` for any other git failure
 */
export async function buildContractBase(ctx, { task, base }) {
  const baseTree = await ctx.git.treeOf(base)
  if (baseTree === null) throw new RatchetError('E_GIT_NOT_FOUND', `the base commit ${base} does not exist`, { rev: base })
  const { files } = task.contract
  if (files.length === 0) return { conflict: false, commit: base, tree: baseTree, created: false }
  const contractCommit = task.contract.commit === null ? null : await ctx.git.resolveCommit(task.contract.commit)
  if (contractCommit === null) {
    throw new RatchetError('E_GIT_CONTRACT_MISSING', `the contract commit of task ${task.id} (${task.contract.commit}) does not exist`, { taskId: task.id })
  }
  const { colliding, missing } = await contractAgainst(ctx, { files, contractCommit, at: base })
  if (missing.length > 0) {
    throw new RatchetError('E_GIT_CONTRACT_MISSING', `the contract commit of task ${task.id} does not hold ${missing.join(', ')}`, { taskId: task.id, paths: missing })
  }
  if (colliding.length > 0) {
    return { conflict: true, paths: colliding, detail: `contract files collide with different content at the integration tip: ${colliding.join(', ')}` }
  }
  const built = await ctx.git.buildCommit({
    base,
    parents: [base],
    take: [{ from: contractCommit, paths: files }],
    message: `ratchet: contract base of ${task.id}`,
  })
  if (built.tree === baseTree) return { conflict: false, commit: base, tree: baseTree, created: false }
  return { conflict: false, commit: built.commit, tree: built.tree, created: true }
}

/**
 * Whether the previous attempt's changes can be the start of the next attempt, and as which commit (section 6.3 step
 * 2). The previous attempt is the newest that left a candidate (RR-11): one that left none (an `infra`, `aborted` or
 * `crashed` attempt, a change too large to take) is passed over, and a `trespass` ends the search, since nothing is
 * carried past one. Its candidate itself when the candidate is built on the current integration tip `B`. RR-11: when
 * the tip moved since, the candidate's own change (from its parent, the contract base it was measured against)
 * applied onto the new contract base, when it applies there without a conflict (`append-only.mjs` merges a
 * `parallel.appendOnlyPaths` file both added to). The result is a commit no ref names, as a contract base is.
 *
 * Not carried: no attempt left a candidate; a candidate that no longer exists, or that git could not apply; a change
 * that conflicts with what the project became since (`paths`); and the change of an attempt a batched run took back
 * out (section 7.10), which is redone from the tip that was measured without it.
 *
 * @param {object} ctx
 * @param {{ task: object, base: string, contractBase: string }} options `task` as stored before this attempt
 *   (its last attempt record is the previous attempt); `base`: `B`; `contractBase`: this attempt's
 * @returns {Promise<{ carried: true, commit: string, replayed: boolean, attempt: number } | { carried: false, why: 'none' | 'gone' | 'reverted' | 'conflict', paths?: string[], attempt?: number }>}
 *   `replayed`: the commit is the change applied onto a tip that moved, not the candidate itself; `attempt`: whose
 *   changes they are (also when they cannot be carried)
 */
export async function previousStart(ctx, { task, base, contractBase }) {
  const previous = [...task.attempts].reverse().find((attempt) => typeof attempt.commit === 'string' || attempt.outcome === 'trespass')
  if (previous === undefined || typeof previous.commit !== 'string') return { carried: false, why: 'none' }
  const candidate = await ctx.git.resolveCommit(previous.commit)
  if (candidate === null) return { carried: false, why: 'gone', attempt: previous.n }
  if (await ctx.git.isAncestor(base, candidate)) return { carried: true, commit: candidate, replayed: false, attempt: previous.n }
  if (previous.reverted !== undefined && previous.reverted !== null) return { carried: false, why: 'reverted', attempt: previous.n }
  try {
    const [parent] = (await ctx.git.ok(['rev-list', '--parents', '-n', '1', candidate])).trim().split(/\s+/).slice(1)
    if (parent === undefined) return { carried: false, why: 'gone', attempt: previous.n }
    const merged = await mergeTreeAppending(ctx, { base: parent, ours: contractBase, theirs: candidate, direction: 'apply' })
    if (merged.conflict) return { carried: false, why: 'conflict', paths: merged.paths, attempt: previous.n }
    const commit = await ctx.git.commitTree({ tree: merged.tree, parents: [contractBase], message: `ratchet: the change of ${task.id} attempt ${previous.n}, applied onto ${base}` })
    return { carried: true, commit, replayed: true, attempt: previous.n }
  } catch (error) {
    // Carrying the change over is a help, not a step of the attempt: a git failure here starts the attempt afresh.
    if (!isRatchetError(error, 'E_GIT')) throw error
    ctx.log('warn', `the change of ${task.id} attempt ${previous.n} could not be applied onto ${base} (${error.message}); the attempt starts from the contract base`)
    return { carried: false, why: 'gone', attempt: previous.n }
  }
}

/**
 * The start of an attempt from what `previousStart` found (section 6.3 step 2): the previous attempt's changes when
 * they are wanted and can be carried, otherwise the contract base.
 * @param {{ carry: Awaited<ReturnType<typeof previousStart>>, wanted: boolean, contractBase: string }} facts `wanted`:
 *   `attempts.retryFrom: "previous"`, or the coach's `startFrom: "previous"` (section 6.5)
 * @returns {{ commit: string, from: 'contract-base' | 'previous', attempt?: number, replayed?: true, lost?: { why: string, paths: string[], attempt?: number } }}
 *   `from` tells the brief whether the previous attempt's changes are present in the working directory; `attempt`:
 *   whose they are; `replayed`: they are there on top of what the project became since; `lost`: they were wanted and
 *   could not be carried
 */
export function startFrom({ carry, wanted, contractBase }) {
  const fresh = { commit: contractBase, from: 'contract-base' }
  if (!wanted) return fresh
  if (carry.carried) return { commit: carry.commit, from: 'previous', attempt: carry.attempt, ...(carry.replayed ? { replayed: true } : {}) }
  // An attempt without a candidate has nothing to lose; a change a batched run took back out is redone, as before.
  return carry.why === 'none' || carry.why === 'reverted' ? fresh : { ...fresh, lost: { why: carry.why, paths: carry.paths ?? [], attempt: carry.attempt } }
}

/**
 * The task lint (QUALITY.md Q8) on the tree a task starts from: `lint.lintTask` with the facts read from
 * a checkout of the contract base.
 * @param {object} ctx
 * @param {object} task
 * @param {{ cwd: string, protectedSet: { matches(path: string): boolean } }} options `cwd`: a checkout of
 *   the contract base
 * @returns {Promise<{ code: string, message: string }[]>}
 */
async function lintAtAdmission(ctx, task, { cwd, protectedSet }) {
  const present = (path) => fileType(join(cwd, path)) !== null
  const mayWrite = writableProtected(task, present)
  const contractTexts = {}
  for (const file of task.contract.files) {
    let read = null
    try {
      read = readFileLimited(join(cwd, file), MAX_LINT_FILE_BYTES)
    } catch (error) {
      if (!isRatchetError(error, 'E_FILE_NOT_REGULAR')) throw error
    }
    if (read !== null) contractTexts[file] = read.data.toString('utf8')
  }
  const asked = [task.title, task.goal, ...task.acceptance].flatMap((text) => pathsInProse(text)).filter((path) => !present(path))
  const ignored = new Set()
  for (const path of new Set(asked)) {
    const answer = await runArgv({ argv: ['git', 'check-ignore', '-q', '--no-index', path], cwd, timeoutSec: 10, env: ctx.env })
    if (answer.exitCode === 0) ignored.add(path)
  }
  return lintTask(task, {
    contractTexts,
    exists: present,
    isProtected: (path) => protectedSet.matches(path) && !mayWrite(path),
    isIgnored: (path) => ignored.has(path),
    forbiddenTexts: [...pathSpellings(ctx.repo), ...pathSpellings(ctx.stateDir)],
    limits: ctx.config.plan.limits,
  })
}

/**
 * The contract gate itself: rules 1 to 5 of section 7.1, in order. Reads and runs; changes nothing in
 * the ledger.
 * @param {object} ctx
 * @param {object} task a `proposed` task
 * @param {{ problems: string[], unprotected: boolean, tasks: object[], state: object | null, signal: AbortSignal | null }} options
 * @returns {Promise<{ result: string, detail: string, flags: string[], reproduction: object | null }>} `result`
 *   is `admitted` or the rejection reason
 */
async function evaluateContract(ctx, task, { problems, unprotected, tasks, signal }) {
  const reject = (result, detail) => ({ result, detail, flags: [], reproduction: null })
  const byId = indexTasks(tasks)

  // Rule 1: the record validates, check.cmd is non-empty, dependencies exist and form no cycle.
  const invalid = [...problems, ...admissionProblems(task, byId), ...missionProblems(ctx, task), ...discoveryTaskProblems(ctx, task), ...areaAdmissionProblems(ctx, task)]
  if (invalid.length > 0) return reject('invalid', [...new Set(invalid)].join('; '))
  if (ctx.config.mission.enforce && tasks.some((other) => other.id !== task.id && missionProblems(ctx, other).length === 0 && ['ready', 'running', 'gated', 'blocked'].includes(other.status) && other.check.cmd === task.check.cmd && JSON.stringify([...(other.requirements ?? [])].sort()) === JSON.stringify([...(task.requirements ?? [])].sort()))) return reject('duplicate-requirement-work', 'the same requirement/check already has unfinished work')
  // Section 6.2: a proposed task whose dependency was rejected or withdrawn is rejected with that reason
  // (7.7: a planned task whose `#n` dependency was just rejected). A human's task is never left
  // `proposed`: a dead dependency is not one of the five admission rules, so the task is admitted,
  // becomes `ready`, and housekeeping blocks it with an escalation, which is how the human gets asked.
  const deps = dependencyState(task, byId)
  if (deps.state === 'dead' && task.origin !== 'human') {
    return reject(deps.reason, `depends on ${deps.waitingOn.join(', ')}, which is ${deps.reason.slice('dependency-'.length)}`)
  }

  // Rule 2: contract files are new paths at the integration tip and exist in the contract commit.
  const tip = await integrationTip(ctx)
  const { files } = task.contract
  if (files.length > 0) {
    const contractCommit = task.contract.commit === null ? null : await ctx.git.resolveCommit(task.contract.commit)
    const { existing, missing } = await contractAgainst(ctx, { files, contractCommit, at: tip })
    if (existing.length > 0) return reject('contract-modifies-existing', `contract files must be new paths; these exist at the integration tip: ${existing.join(', ')}`)
    if (missing.length > 0) {
      return reject('contract-file-missing', contractCommit === null
        ? `the contract commit ${task.contract.commit} does not exist`
        : `not a regular file in the contract commit: ${missing.join(', ')}`)
    }
  } else if (task.origin !== 'human' && task.origin !== 'steward') {
    // QUALITY.md Q2: a steward's check is an assertion the supervisor wrote into the sealed record; there
    // is no test file an agent could have written or could edit.
    return reject('contract-missing', `a task of origin ${task.origin} must carry at least one contract file`)
  }
  // QUALITY.md Q2: a profile whose proof is "behaviour was kept" needs the suite that shows it.
  if (policyOf(task).regression === 'gate' && !hasCommand(ctx.config.project.regression.cmd)) {
    return reject('no-regression-command', `a task of profile ${profileOf(task)} is accepted only when the whole test suite still passes, and project.regression.cmd is not set`)
  }
  // QUALITY.md Q11: a test rewrite is accepted on four proofs, and the review is one of them.
  if (rewritesTests(ctx.config, task) && (ctx.config.roles.verifier === null || ctx.config.verification.mode === 'off')) {
    return reject('no-reviewer', 'a task that rewrites existing tests is accepted only after an independent review of what the rewritten tests assert: set roles.verifier and a verification.mode other than "off"')
  }

  // Rule 3: the effective protected set is not empty, unless a human overrode that for this task.
  const flags = []
  const protectedSet = await effectiveProtected(ctx, task, { base: tip, tasks })
  if (protectedSet.empty) {
    if (!unprotected && !task.flags.includes('self-graded')) {
      return reject('check-unprotected', 'nothing the check depends on is protected: set project.protected, add --protect globs or contract files, or pass --unprotected')
    }
    flags.push('self-graded')
  }

  // Rule 4: fail-first, on integration plus the contract files, after setup.
  const contractBase = await buildContractBase(ctx, { task, base: tip })
  if (contractBase.conflict) return reject('contract-modifies-existing', contractBase.detail)
  const evidence = (name) => ctx.paths.evidence(task.id, 0, `${name}.out`)
  const scratch = ctx.paths.scratch({ taskId: task.id, attempt: 0, purpose: 'admit' })
  // A command the supervisor itself cut short decides nothing: the task stays proposed.
  const interrupted = (result) => {
    if (result.aborted !== true) return
    throw new RatchetError('E_ABORTED', `interrupted while the contract gate ran on task ${task.id}; the task stays proposed`, { taskId: task.id })
  }
  // Validate the submitted harness independently. A validator cannot change the fail-first checkout.
  const preflight = ctx.config.project.contractPreflight
  if (files.length > 0 && hasCommand(preflight?.cmd)) {
    const dir = ctx.paths.scratch({ taskId: task.id, attempt: 0, purpose: 'contract-preflight' })
    const result = await ctx.git.withScratch({ commit: contractBase.commit, dir }, (cwd) => runStep(ctx, {
      ...preflight, cwd, signal, outputFile: evidence('contract-preflight'),
      env: { RATCHET_CONTRACT_FILES: JSON.stringify(files), RATCHET_TASK_ID: task.id },
    }))
    assertSealed(ctx, `the contract preflight ran for task ${task.id}`)
    interrupted(result)
    if (result.state !== 'pass') {
      const reason = result.state === 'fail' ? 'contract-preflight-failed' : 'check-undetermined'
      return reject(reason, `contract preflight: ${result.detail}\n${result.tail.slice(-1000)}`)
    }
  }
  let checkMs = null
  const verdict = await ctx.git.withScratch({ commit: contractBase.commit, dir: scratch }, async (cwd) => {
    // QUALITY.md Q8: defects the supervisor can see without running anything, before anything is run.
    if (ctx.config.lint.tasks !== 'off') {
      const problems = await lintAtAdmission(ctx, task, { cwd, protectedSet })
      if (problems.length > 0) {
        ctx.journal.append('task.lint', { taskId: task.id, mode: ctx.config.lint.tasks, problems })
        if (ctx.config.lint.tasks === 'reject') return reject('lint', lintText(problems))
      }
    }
    // FLOW.md F11.8: a check that is the whole suite proves nothing the gate does not already run.
    if (ctx.config.tests.fullSuiteCheck !== 'allow') {
      const problem = fullSuiteProblem(ctx.config, task)
      if (problem !== null) {
        ctx.journal.append('task.lint', { taskId: task.id, mode: ctx.config.tests.fullSuiteCheck, problems: [problem] })
        if (ctx.config.tests.fullSuiteCheck === 'refuse') return reject('lint', lintText([problem]))
      }
    }
    const setup = await runSetup(ctx, { cwd, outputFile: evidence('setup'), signal })
    interrupted(setup)
    if (setup.state !== 'skipped' && setup.state !== 'pass') return reject('check-undetermined', `project.setup did not pass on the baseline: ${setup.detail}`)
    // FLOW.md F15.3: a check that names a protected file existing nowhere is admitted, then held: never refused.
    const missing = missingCheckFiles(task, { cwd, protectedSet })
    if (missing.length > 0) return { result: 'admitted', detail: '', flags, reproduction: null, missing }
    // A check an agent chose runs no longer than the configured maximum for that agent.
    const timeoutSec = boundedTimeout(ctx.config, task.origin, task.check.timeoutSec)
    const check = await runStep(ctx, { cmd: task.check.cmd, timeoutSec, cwd, outputFile: evidence('check'), signal })
    interrupted(check)
    if (check.state === 'pass') return reject('check-passes-on-baseline', 'the check already passes on the baseline: there is nothing to do, or the check cannot fail')
    if (check.state !== 'fail') return reject('check-undetermined', `the check is undetermined on the baseline: ${check.detail}`)
    // Rule 4b (section 7.8): the check must fail for the right reason. A module it cannot load that no
    // worker may write (a protected or contract path) means no change can ever make it pass.
    if (ctx.config.sizing.importCheck) {
      const contractPaths = new Set(task.contract?.files ?? [])
      // QUALITY.md Q2: a file a test steward is asked to write is not one "no worker can supply".
      const mayWrite = writableProtected(task, (path) => fileType(join(cwd, path)) !== null)
      const broken = brokenImports({ output: stepOutput(check.outputFile, check.tail), cwd, isProtected: (path) => (contractPaths.has(path) || protectedSet.matches(path)) && !mayWrite(path) })
      if (broken.length > 0) {
        // FLOW.md F14.5: a directory loaded as a module (`node --test test/server/`) is missing nothing, and no
        // worker can make it load: the check names the directory where it means its files.
        const dirs = broken.filter((entry) => fileType(join(cwd, ...entry.path.split('/'))) === 'dir')
        if (dirs.length > 0) {
          return reject('check-broken-import', `the check fails because it loads the directory ${dirs.map((entry) => entry.path).join(', ')} as a module, which no change can make work: name the test files instead (for node --test, the files or a quoted glob such as "${dirs[0].path}/*.test.mjs")`)
        }
        return reject('check-broken-import', `the check fails because it cannot load ${broken.map((entry) => entry.path).join(', ')}, which is protected, so no worker can supply it. Commit the missing file on the main branch (and run "ratchet sync"), or include it in the task's contract files`)
      }
    }
    const reproduction = { cmd: task.check.cmd, detail: check.detail, tail: check.tail, outputFile: check.outputFile }
    checkMs = Number.isFinite(check.ms) ? Math.round(check.ms) : null

    // Rule 5: an improve task has a metric that yields a number, is protected, and can reach a threshold.
    if (task.kind === 'improve') {
      const { metric } = task
      const prepared = prepareMetricCheckout(ctx, { metric, cwd })
      if (!prepared.ok) return reject('metric-undetermined', `the held-out metric files could not be written into the baseline checkout (${prepared.problem})`)
      const measured = await measureMetric(ctx, { metric, cwd, outputFile: evidence('metric'), signal })
      interrupted(measured)
      if (measured.value === null) return reject('metric-undetermined', `on the baseline, ${measured.detail}`)
      if (!metric.heldout) {
        const present = await treeEntriesAt(ctx, contractBase.commit, metric.files)
        const absent = metric.files.filter((path) => present.get(path)?.type !== 'blob')
        if (metric.files.length === 0 || absent.length > 0) {
          return reject('metric-unprotected', metric.files.length === 0
            ? 'the metric must be held out (metric.heldout) or name the files it is computed by (metric.files)'
            : `metric.files that do not exist at the baseline: ${absent.join(', ')}`)
        }
      }
      if (lookPlan(metric) === null) {
        return reject('metric-unreachable', `with minPairs ${metric.minPairs}, maxPairs ${metric.maxPairs} and alpha ${metric.alpha} no look can reach its threshold`)
      }
    }
    return { result: 'admitted', detail: '', flags, reproduction }
  })
  // The check (and the setup and metric) ran with the supervisor's rights, and a planner may have written
  // it: anything it did to the state directory is found before the verdict is recorded (section 9.6).
  assertSealed(ctx, `the contract gate ran the commands of task ${task.id}`)
  // QUALITY.md Q11: a test rewrite is bound to the planted bugs its tests catch now. The steward brings
  // its own kill set; a person's rewrite is given one here, made the same way, on the contract base.
  if (verdict.result === 'admitted' && rewritesTests(ctx.config, task) && (task.preserve ?? []).length === 0) {
    const kill = await killSetAtAdmission(ctx, task, { commit: contractBase.commit, tasks, signal })
    assertSealed(ctx, `the kill set of task ${task.id} was measured`)
    if (kill.aborted) throw new RatchetError('E_ABORTED', `interrupted while the kill set of task ${task.id} was measured; the task stays proposed`, { taskId: task.id })
    if (kill.problem !== null) return { ...reject('no-kill-set', `a task that rewrites existing tests is bound to the planted bugs those tests catch now, and none could be found: ${KILL_SET_PROBLEMS[kill.problem] ?? `measuring what they catch did not hold (${kill.problem.slice('preservation-'.length)}): a test command that does not pass on the unchanged code, or that fails with a change no program can observe`}`), checkMs }
    return { ...verdict, checkMs, preserve: kill.preserve }
  }
  return { ...verdict, checkMs }
}

/** Why a test rewrite has no kill set, for the person who asked for it. */
const KILL_SET_PROBLEMS = Object.freeze({
  'no-test-map': 'nothing is known to connect these tests to the source files they test. Add a stewardship.tests.map entry whose tests globs match them, or rewrite tests that accepted tasks brought as contract files',
  'preservation-nothing-caught': 'the tests catch none of the bugs planted in the code they test, so nothing would show what a rewrite keeps',
})

/**
 * The kill set of a person's test rewrite (QUALITY.md Q11), as the steward makes it for its own: the
 * preservation plan of the files it rewrites, measured at `commit`.
 * @param {object} ctx
 * @param {object} task
 * @param {{ commit: string, tasks: readonly object[], signal: AbortSignal | null }} options
 * @returns {ReturnType<typeof rewriteKillSet>}
 */
async function killSetAtAdmission(ctx, task, { commit, tasks, signal }) {
  const { health, project } = ctx.config
  const notSource = [...DEFAULT_EXCLUDE, ...health.exclude, ...project.protected]
  const sources = (await ctx.git.listTree(commit))
    .filter((entry) => entry.type === 'blob' && matchAny(health.include, entry.path) && !matchAny(notSource, entry.path))
    .map((entry) => entry.path)
  const plan = await preservationPlan(ctx, { files: task.rewrites, tasks, sources })
  return rewriteKillSet(ctx, { commit, plan, signal })
}

/**
 * Run the contract gate on a `proposed` task and record the answer: journal `task.contract`, and either
 * reject the task (`statusReason` is the reason) or admit it. An admitted task becomes `ready` at once
 * when its origin is `human`, when `plan.approval` is `contract-gate` (not for a task of origin `auditor`:
 * the role that reported a gap does not close it unseen, FLOW.md F4.6), or when `approve` is set; otherwise
 * it stays `proposed` until `ratchet task approve`.
 *
 * @param {object} ctx
 * @param {string} id
 * @param {{ problems?: readonly (string | { path: string, message: string })[], unprotected?: boolean, approve?: boolean, signal?: AbortSignal | null }} [options]
 *   `problems`: what `ledger.createTask` found wrong with the input (they make the task `invalid`);
 *   `unprotected`: the human's `--unprotected` override
 * @returns {Promise<{ taskId: string, admitted: boolean, result: string, detail: string, status: string, task: object, reproduction: object | null }>}
 *   `result` is `admitted` or the rejection reason; `status` is the task's status afterwards
 * @throws {RatchetError} `E_NOT_FOUND_TASK`; `E_TRANSITION` when the task is not `proposed`;
 *   `E_PRECONDITION_NO_INTEGRATION`; `E_GIT` when git fails and `E_ABORTED` when `signal` interrupted a
 *   command (in both cases the task stays `proposed` and nothing is journaled); `E_INTEGRITY_VIOLATION`
 *   when the state directory changed while the gate's commands ran (nothing is recorded)
 */
export async function admitTask(ctx, id, { problems = [], unprotected = false, approve = false, signal = null } = {}) {
  let task = loadTask(ctx, id)
  if (task.status !== 'proposed') {
    throw new RatchetError('E_TRANSITION', `task ${id} is ${task.status}; the contract gate admits proposed tasks only`, { taskId: id, from: task.status })
  }
  const listed = problems.map((problem) => (typeof problem === 'string' ? problem : problem.path === '' ? problem.message : `${problem.path} ${problem.message}`))
  const verdict = await evaluateContract(ctx, task, { problems: listed, unprotected, tasks: loadTasks(ctx), signal })
  const event = { taskId: id, result: verdict.result }
  if (verdict.detail !== '') event.detail = verdict.detail
  if (verdict.missing !== undefined) event.missing = verdict.missing
  // Section 7.8: the cost of one run of the check, for the work budget the brief states.
  if (Number.isFinite(verdict.checkMs)) event.checkMs = verdict.checkMs
  if (verdict.preserve !== undefined) event.preserved = verdict.preserve.length
  ctx.journal.append('task.contract', event)

  if (verdict.result !== 'admitted') {
    task = transitionTask(ctx, id, 'rejected', { reason: verdict.result })
    return { taskId: id, admitted: false, result: verdict.result, detail: verdict.detail, status: task.status, task, reproduction: null }
  }
  if (verdict.preserve !== undefined) {
    task = updateTask(ctx, id, (stored) => {
      stored.preserve = verdict.preserve
    })
  }
  const contractCommit = await ensureContractRef(ctx, task)
  if (contractCommit !== null && contractCommit !== task.contract.commit) {
    task = updateTask(ctx, id, (stored) => {
      stored.contract.commit = contractCommit
    })
  }
  if (verdict.flags.length > 0) task = addFlags(ctx, id, verdict.flags)
  if (approve || task.origin === 'human' || (approvalPolicy(ctx.config, 'plan') === 'contract-gate' && (task.origin !== 'auditor' || projectAuthorized(ctx.config)))) {
    task = transitionTask(ctx, id, 'ready', { reason: 'admitted' })
    if (verdict.missing !== undefined) task = await holdForMissingCheck(ctx, id, { paths: verdict.missing, signal })
  }
  return { taskId: id, admitted: true, result: 'admitted', detail: '', status: task.status, task, reproduction: verdict.reproduction }
}

/**
 * `ratchet task approve`: run the contract gate again on a `proposed` task and, if it still admits the
 * task, make it `ready`.
 * @param {object} ctx
 * @param {string} id
 * @param {{ signal?: AbortSignal | null }} [options]
 * @returns {ReturnType<typeof admitTask>}
 */
export async function approveTask(ctx, id, { signal = null } = {}) {
  return admitTask(ctx, id, { approve: true, signal })
}

/**
 * The order in which the tasks of one submission are gated: a task after the tasks of the same
 * submission it depends on, otherwise in the order given.
 * @param {(string | null)[]} ids id per input
 * @param {string[][]} deps resolved dependencies per input
 * @returns {number[]} indexes
 */
function gateOrder(ids, deps) {
  const indexOf = new Map(ids.map((id, index) => [id, index]))
  const order = []
  const state = new Array(ids.length).fill(0)
  const visit = (index) => {
    if (state[index] !== 0) return
    state[index] = 1
    for (const dep of deps[index]) {
      if (indexOf.has(dep)) visit(indexOf.get(dep))
    }
    state[index] = 2
    order.push(index)
  }
  ids.forEach((_, index) => visit(index))
  return order
}

/**
 * Create tasks and run the contract gate on each (`ratchet task add`, `task import`, the planner).
 *
 * Every record is stored first, then each is gated, a task after the tasks of the same submission it
 * depends on; so a dependency cycle inside one import is seen, and a planned task whose dependency was
 * just rejected is rejected as `dependency-rejected` (a human's task in that position is admitted and
 * blocked by the dependency sweep). A record that does not validate is still stored, as `rejected` with
 * reason `invalid`.
 *
 * Ids are checked before anything is written: an unusable id, an id that is already taken or one used
 * twice in the submission refuses the whole submission.
 *
 * @param {object} ctx
 * @param {readonly unknown[]} inputs partial task records (see `ledger.normalizeTaskInput`)
 * @param {{ origin?: string | null, unprotected?: boolean, indexDeps?: boolean, signal?: AbortSignal | null }} [options]
 *   `origin`: force the origin of every task (the planner passes `planner`); `unprotected`: the human's
 *   `--unprotected`; `indexDeps`: a dependency written `"#n"` names the n-th task of this submission
 *   (section 7.7)
 * @returns {Promise<{ taskId: string, admitted: boolean, result: string, detail: string, status: string, task: object, reproduction: object | null }[]>}
 *   one entry per input, in input order
 * @throws {RatchetError} `E_USAGE_TASK_ID`, `E_USAGE_TASK_EXISTS` (exit 3, nothing written)
 */
export async function submitTasks(ctx, inputs, { origin = null, unprotected = false, indexDeps = false, signal = null } = {}) {
  if (!Array.isArray(inputs)) throw new RatchetError('E_USAGE_TASKS', 'tasks must be given as an array of task records')
  const ids = inputs.map((input) => (isObject(input) && input.id !== undefined ? input.id : null))
  for (const [index, id] of ids.entries()) {
    if (id === null) continue
    if (!isTaskId(id)) throw new RatchetError('E_USAGE_TASK_ID', `not a usable task id: ${JSON.stringify(id)} (use [A-Za-z0-9_-]{1,32})`, { taskId: id })
    if (taskExists(ctx, id) || ids.indexOf(id) !== index) throw new RatchetError('E_USAGE_TASK_EXISTS', `a task with id ${id} already exists`, { taskId: id })
  }
  const reserved = ids.filter((id) => id !== null)
  for (const [index, id] of ids.entries()) {
    if (id !== null) continue
    ids[index] = allocateTaskId(ctx, reserved)
    reserved.push(ids[index])
  }
  const records = inputs.map((input, index) => {
    if (!isObject(input) || !indexDeps || !Array.isArray(input.deps)) return input
    const deps = input.deps.map((dep) => {
      const match = typeof dep === 'string' ? /^#(\d+)$/.exec(dep) : null
      return match !== null && Number(match[1]) < ids.length && Number(match[1]) !== index ? ids[Number(match[1])] : dep
    })
    return { ...input, deps }
  })

  const created = records.map((record, index) => createTask(ctx, record, { id: ids[index], origin }))
  return gateInOrder(ctx, ids, {
    deps: created.map(({ task }) => task.deps),
    problems: created.map(({ problems }) => problems),
    unprotected,
    signal,
  })
}

/**
 * Run the contract gate on several tasks, a task after the tasks of the same list it depends on.
 * @param {object} ctx
 * @param {string[]} ids
 * @param {{ deps: string[][], problems: readonly unknown[][], unprotected: boolean, signal: AbortSignal | null }} options
 *   `deps` and `problems` per id
 * @returns {Promise<object[]>} the results of `admitTask`, in the order of `ids`
 */
async function gateInOrder(ctx, ids, { deps, problems, unprotected, signal }) {
  const results = new Array(ids.length)
  for (const index of gateOrder(ids, deps)) {
    results[index] = await admitTask(ctx, ids[index], { problems: problems[index] ?? [], unprotected, signal })
  }
  return results
}

/**
 * Run the contract gate on tasks that are already stored and still `proposed` (the planned tasks whose
 * admission an interruption cut short), as `submitTasks` would have: a task after the tasks of the same
 * list it depends on, so a task whose dependency is rejected now is `dependency-rejected`.
 *
 * @param {object} ctx
 * @param {readonly string[]} ids
 * @param {{ signal?: AbortSignal | null }} [options]
 * @returns {Promise<{ taskId: string, admitted: boolean, result: string, detail: string, status: string, task: object, reproduction: object | null }[]>}
 *   one entry per id, in the order given
 * @throws {RatchetError} as `admitTask`; the tasks not gated yet stay `proposed`
 */
export async function admitTasks(ctx, ids, { signal = null } = {}) {
  const list = [...ids]
  return gateInOrder(ctx, list, { deps: list.map((id) => loadTask(ctx, id).deps), problems: [], unprotected: false, signal })
}

/**
 * Re-admission at attempt start (section 6.3 step 3): in a scratch repository of the contract base,
 * after setup, run the check and the extra checks. When the primary check fails, defer verifier-origin
 * probes until candidate grading: they may require the missing feature to exist. Other extra checks
 * still run, and unknown primary/non-verifier results still block re-admission. Verifier checks run in a second scratch
 * repository of the contract base, after its own setup, with their held-out files written there and
 * nowhere else (`gate.runChecks` with `heldoutCheckout`, as in the done gate).
 *
 * | `result` | Meaning |
 * |---|---|
 * | `satisfied` | everything passes: outcome `satisfied`, no worker runs (never for a reviewer's observation, FLOW.md F6.3) |
 * | `infra` | setup did not pass, in either checkout (`cause: "setup"`), a check is undetermined (`cause: "gate"`), or git failed (`cause: "git"`) |
 * | `proceed` | something fails: run the worker; `reproduction` is the first failing check's output (null for an observation's follow-up whose checks pass) |
 * | `aborted` | the supervisor was interrupted |
 *
 * The command output goes to `readmit-*.out` and a summary to `readmit.json` in the attempt's evidence
 * (with `heldoutSetup`, the setup of the second checkout, when one was made, and an extra check's
 * `problem` when its held-out files could not be written).
 *
 * @param {object} ctx
 * @param {{ task: object, attempt: number, contractBase: string, signal?: AbortSignal | null }} options
 * @returns {Promise<{ result: 'satisfied' | 'infra' | 'proceed' | 'aborted' | 'check-missing', cause: string | null, detail: string, reference: { setup: string, check: string | null, extraChecks: Record<string, string> } | null, reproduction: { step: string, id: string | null, origin: string, acceptance: number | null, cmd: string, detail: string, tail: string, outputFile: string | null } | null }>}
 *   `reference` is what `gate.runDoneGate` takes as `reference`. A `reproduction` of origin `verifier`
 *   must reach the worker by id and output only, never with its `cmd`
 */
export async function readmit(ctx, { task, attempt, contractBase, signal = null }) {
  const evidence = (name) => ctx.paths.evidence(task.id, attempt, `readmit-${name}.out`)
  const scratch = ctx.paths.scratch({ taskId: task.id, attempt, purpose: 'readmit' })
  // Checks an agent chose run no longer than the configured maximum for that agent, even when an older
  // record still holds a larger timeout.
  const bounded = {
    ...task,
    check: { ...task.check, timeoutSec: boundedTimeout(ctx.config, task.origin, task.check.timeoutSec) },
    extraChecks: task.extraChecks.map((extra) => ({ ...extra, timeoutSec: boundedTimeout(ctx.config, extra.origin, extra.timeoutSec) })),
  }
  // Verifier-origin checks run in a second scratch repository of CB (section 7.2 step 6), so no held-out
  // file is present where the check and the other extra checks run: their failing output becomes the
  // brief's reproduction.
  const heldoutCheckout = { commit: contractBase, dir: ctx.paths.scratch({ taskId: task.id, attempt, purpose: 'readmit-heldout' }) }
  let setup = null
  let series = null
  let migration = null
  let tipMigration = null
  let missing = []
  try {
    await ctx.git.withScratch({ commit: contractBase, dir: scratch }, async (cwd) => {
      setup = await runSetup(ctx, { cwd, outputFile: evidence('setup'), signal })
      if (setup.state !== 'skipped' && setup.state !== 'pass') return
      // FLOW.md F15.3: a protected file the check names that is not here exists nowhere: hold, spend no try.
      missing = missingCheckFiles(task, { cwd, protectedSet: await effectiveProtected(ctx, task, { base: contractBase }) })
      if (missing.length > 0) return
      series = await runChecks(ctx, { task: bounded, cwd, outputFile: evidence, stopAtFirst: false, deferVerifierUntilCheckPass: true, heldoutCheckout, signal })
      if (series.check.state === 'pass' && series.extraChecks.every((extra) => extra.result?.state === 'pass')) {
        const priorBase = [...(task.attempts ?? [])].reverse().find((record) => typeof record.base === 'string')?.base ?? null
        const migrationPaths = await migrationCandidatePaths(ctx, { base: priorBase, candidate: contractBase, contractPaths: task.contract?.files ?? [] })
        const currentTip = await integrationTip(ctx)
        migration = await validateTestMigrations(ctx, { cwd, candidate: contractBase, base: currentTip, paths: migrationPaths, signal, verifyRegression: true })
        if (migration.state === 'pass') {
          const tip = await integrationTip(ctx)
          const tipScratch = ctx.paths.scratch({ taskId: task.id, attempt, purpose: 'readmit-migration-tip' })
          tipMigration = await ctx.git.withScratch({ commit: tip, dir: tipScratch }, async (tipCwd) => {
            const tipSetup = await runSetup(ctx, { cwd: tipCwd, outputFile: evidence('migration-tip-setup'), signal })
            if (tipSetup.state !== 'skipped' && tipSetup.state !== 'pass') return { state: 'fail', detail: 'integration setup failed before migration readmission: ' + tipSetup.detail }
            return validateTestMigrations(ctx, { cwd: tipCwd, candidate: tip, base: tip, paths: migration.manifests.map((entry) => entry.path), signal, verifyRegression: true, forceRegression: migration.requiredRegression })
          })
          if (tipMigration.state !== 'pass' || (JSON.stringify(tipMigration.manifests) !== JSON.stringify(migration.manifests) || tipMigration.policySha256 !== migration.policySha256)) {
            migration = { state: tipMigration.state === 'aborted' ? 'aborted' : 'fail', detail: 'migration is not identically present and verified on the integration tip: ' + (tipMigration.detail ?? tipMigration.state) }
          }
        }
      }
    })
  } catch (error) {
    if (!isRatchetError(error, 'E_GIT')) throw error
    return { result: 'infra', cause: 'git', detail: error.message, reference: null, reproduction: null }
  }
  if (missing.length > 0) {
    return { result: 'check-missing', cause: null, detail: `the check names ${missing.join(', ')}, which exists nowhere: not on the integration branch, not in the task's contract files`, reference: null, reproduction: null, paths: missing }
  }
  const steps = { setup, check: series?.check ?? null, extraChecks: series?.extraChecks ?? [] }
  const reference = referenceOf(steps)
  const ran = series === null ? [] : [
    { step: 'check', id: null, origin: 'task', acceptance: null, cmd: task.check.cmd, result: series.check },
    ...series.extraChecks.filter((extra) => extra.result !== null).map((extra) => ({ step: `extra:${extra.id}`, id: extra.id, origin: extra.origin, acceptance: extra.acceptance, cmd: extra.cmd, result: extra.result })),
  ]
  const naming = (entry) => (entry.id === null ? 'the check' : `extra check ${entry.id}`)
  let answer
  if (migration?.state === 'fail' || migration?.state === 'aborted') {
    answer = { result: migration.state === 'aborted' ? 'aborted' : 'infra', cause: migration.state === 'aborted' ? null : 'gate', detail: migration.detail, reproduction: null }
  } else if ([setup, ...ran.map((entry) => entry.result)].some((result) => result.aborted === true)) {
    answer = { result: 'aborted', cause: null, detail: 'the supervisor was interrupted during re-admission', reproduction: null }
  } else if (series === null) {
    answer = { result: 'infra', cause: 'setup', detail: `project.setup did not pass on the contract base: ${setup.detail}`, reproduction: null }
  } else if (ran.every((entry) => entry.result.state === 'pass') && task.finding?.kind === 'observation') {
    // FLOW.md F6.3: the follow-up of a reviewer's observation carries its parent's check, which passes, and no
    // check proves the observation: a worker answers it and the review judges that, never this shortcut.
    answer = { result: 'proceed', cause: null, detail: 'the check passes on the contract base; what the task must answer is a reviewer\'s observation, which no check proves', reproduction: null }
  } else if (ran.every((entry) => entry.result.state === 'pass')) {
    answer = { result: 'satisfied', cause: null, detail: 'the check and every extra check already pass on the contract base', reproduction: null }
  } else {
    const unknown = ran.find((entry) => entry.result.state === 'undetermined')
    if (unknown !== undefined && typeof unknown.result.heldoutSetup === 'string') {
      // The setup of the checkout the hidden checks run in did not pass: a setup, not a gate, problem.
      answer = { result: 'infra', cause: 'setup', detail: `${naming(unknown)} could not run on the contract base: ${unknown.result.detail}`, reproduction: null }
    } else if (unknown !== undefined) {
      // `problem` says which held-out file could not be written; `detail` is a fixed text. This goes to the
      // human (an infra escalation), never to a worker.
      const why = typeof unknown.result.problem === 'string' ? `${unknown.result.detail} (${unknown.result.problem})` : unknown.result.detail
      answer = { result: 'infra', cause: 'gate', detail: `${naming(unknown)} is undetermined on the contract base: ${why}`, reproduction: null }
    } else {
      const failing = ran.find((entry) => entry.result.state === 'fail')
      const { result, ...named } = failing
      answer = { result: 'proceed', cause: null, detail: `${naming(failing)} fails on the contract base`, reproduction: { ...named, detail: result.detail, tail: result.tail, outputFile: result.outputFile } }
    }
  }
  if (answer.result === 'satisfied' && tipMigration?.state === 'pass') {
    try {
      changeState(ctx, null, (current) => {
        if (current.integration !== tipMigration.candidate) throw new Error('integration changed during migration readmission')
        const previous = current.testMigrationProtection
        if (previous?.enabled && previous.baseline !== tipMigration.baseline) throw new Error('migration baseline changed during readmission')
        current.testMigrationProtection = {
          enabled: true,
          baseline: tipMigration.baseline,
          anchor: previous?.anchor ?? tipMigration.anchor,
          discoverySha256: tipMigration.discoverySha256,
          policySha256: tipMigration.policySha256,
          transactions: [...(previous?.transactions ?? []), ...(tipMigration.transactions ?? [])],
          paths: [...new Set([...(previous?.paths ?? []), ...tipMigration.manifests.map((entry) => entry.path)])].sort(),
        }
      })
    } catch (error) {
      answer = { result: 'infra', cause: 'gate', detail: error.message, reproduction: null }
    }
  }
  writeJson(ctx.paths.evidence(task.id, attempt, 'readmit.json'), {
    taskId: task.id,
    attempt,
    contractBase,
    ...(migration && migration.state !== 'skipped' ? { testMigration: migration } : {}),
    ...(tipMigration && tipMigration.state !== 'skipped' ? { testMigrationTip: tipMigration } : {}),
    result: answer.result,
    cause: answer.cause,
    detail: answer.detail,
    setup: stepReceipt(setup),
    check: stepReceipt(steps.check, { cmd: task.check.cmd }),
    extraChecks: steps.extraChecks.map((extra) => {
      const entry = { id: extra.id, origin: extra.origin, ...stepReceipt(extra.result) }
      if (typeof extra.result?.problem === 'string') entry.problem = extra.result.problem
      return entry
    }),
    ...(series?.heldoutSetup ? { heldoutSetup: stepReceipt(series.heldoutSetup) } : {}),
    at: ctx.clock.iso(),
  })
  return { ...answer, reference }
}
