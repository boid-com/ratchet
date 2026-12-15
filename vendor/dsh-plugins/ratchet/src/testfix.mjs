import { approvalPolicy, projectAuthorized } from './authorization.mjs'
import { verifyRepairControls } from './repair-controls.mjs'
/**
 * Broken checks and test fixes (DESIGN.md section 7.9).
 *
 * A broken check is one that cannot pass however its task is done, because a protected file it relies on
 * (a contract helper, the contract itself) cannot do what the check asks. The sizer review and the check
 * review (`sizer.mjs`) confirm one by reproducing its evidence; `markCheckBroken` then blocks the task as
 * `check-broken` and adds a test fix with status `due` to its `testFixes`.
 *
 * A test fix is made at tick step 13 (`testFixesDue`, `runTestFix`):
 *
 * 1. the planner runner, in a scratch repository of the task's contract base, changes protected files
 *    and writes `testfix.json`; only existing protected files are taken from its directory;
 * 2. the supervisor builds the test-fix commit `F` on the integration tip (and a new contract commit when
 *    the task's own contract files changed) and gates it: setup and the regression suite on `F`, the
 *    task's check still failing but without the confirmed `RATCHET-VIOLATION:` lines, the evidence no
 *    longer reproducing, the integrity manifest;
 * 3. approval (`testFixes.approval`): a `test-fix` escalation for the human (`decide --apply`, see
 *    `decideApply`), or the verifier runner's review from a fresh context;
 * 4. applying (`applyTestFix`): integration advances to `F` by compare-and-swap with the receipt, the
 *    task's contract is replaced, and the task returns to `ready` (reason `test-fixed`).
 *
 * Workers never write or see a test fix. Nothing here reads a grading decision back from evidence: what a
 * later step needs is kept in the task's `testFixes` in the sealed ledger.
 */
import { join } from 'node:path'
import { withActivity } from './activity.mjs'
import { checkEvidence } from './auditor.mjs'
import { projectTexts, violationLines } from './brief.mjs'
import { boundedTimeout, hasCommand } from './config.mjs'
import { buildContractBase, ensureContractRef, integrationTip } from './contract.mjs'
import { RatchetError, isRatchetError } from './errors.mjs'
import { assertSealed, decide, loadEscalation, openEscalation, openEscalations, resolveEscalation, taskEscalation } from './escalations.mjs'
import { ensureDir, fileType, readFileLimited, writeAtomic, writeJson } from './fsx.mjs'
import { runSetup } from './gate.mjs'
import { roleCapped } from './holds.mjs'
import { assertRefs } from './integrate.mjs'
import { effectiveProtected, integrationRef, loadTask, orderTasks, resetForRetry, transitionTask, updateTask } from './ledger.mjs'
import { baselineAcceptable, cachedBaseline, changeState, ensureBaseline, measureBaseline, regressionReceipt, regressionStep, runRegression, runStep, stepReceipt } from './regression.mjs'
import { stepOutput } from './sizing.mjs'
import { loadState } from './state.mjs'
import { agentPathProblem } from './structured.mjs'
import { runFreshRole } from './verifier.mjs'

/** The status reason of a task whose check was found broken. */
export const CHECK_BROKEN = 'check-broken'
/** The status reason of a task returned to `ready` by an applied test fix. */
export const TEST_FIXED = 'test-fixed'
/** The most bytes of a diff shown to the reviewer or kept for the human. */
const MAX_DIFF_BYTES = 256 * 1024
const REGULAR_FILE_MODES = Object.freeze(['100644', '100755'])

/**
 * The newest test fix of a task, or null.
 * @param {object} task
 * @returns {object | null}
 */
export function newestTestFix(task) {
  return Array.isArray(task.testFixes) && task.testFixes.length > 0 ? task.testFixes.at(-1) : null
}

/**
 * Change one test fix of a task in the sealed ledger.
 * @param {object} ctx
 * @param {string} taskId
 * @param {number} n
 * @param {object} fields
 * @returns {object} the task as written
 */
function updateFix(ctx, taskId, n, fields) {
  return updateTask(ctx, taskId, (stored) => {
    const fix = (stored.testFixes ?? []).find((entry) => entry.n === n)
    if (fix === undefined) throw new RatchetError('E_NOT_FOUND_TESTFIX', `task ${taskId} has no test fix ${n}`, { taskId, n })
    Object.assign(fix, fields)
  })
}

/**
 * Block a task whose check was found broken (section 7.9): status `blocked`, reason `check-broken`, and a
 * new test fix with status `due` carrying the confirmed problems, in one task write. A `failed` task gets
 * there by the supervisor transition reserved for this case, and its open `task-failed` escalation is
 * resolved: a test fix follows.
 *
 * @param {object} ctx
 * @param {object} task a `ready`, `failed`, or worker-blocked task
 * @param {{ by: 'sizing' | 'check-review', signature?: string | null, problems: object[] }} found the
 *   confirmed problems, each `{ claim, files, evidence: [{ cmd, expect }], violations }`
 * @returns {object} the task as written
 */
export function markCheckBroken(ctx, task, { by, signature = null, problems }) {
  const from = task.status
  const n = (task.testFixes ?? []).reduce((highest, fix) => Math.max(highest, fix.n), 0) + 1
  const fix = {
    n, at: ctx.clock.iso(), by, signature, problems, status: 'due', summary: '', files: [], contractFiles: [], base: null, commit: null,
    contractCommit: null, receipt: null, review: null, escalation: null, detail: '', appliedAt: null, appliedTo: null,
  }
  const addFix = (stored) => {
    stored.testFixes = [...(stored.testFixes ?? []), fix]
  }
  const written = from === 'blocked' ? updateTask(ctx, task.id, (stored) => {
    stored.statusReason = CHECK_BROKEN
    addFix(stored)
  }) : transitionTask(ctx, task.id, 'blocked', {
    reason: CHECK_BROKEN, by: from === 'failed' ? 'check-review' : 'supervisor', change: addFix,
  })
  if (from === 'failed' || from === 'blocked') {
    for (const escalation of openEscalations(ctx, { taskId: task.id, kind: from === 'failed' ? 'task-failed' : 'task-blocked' })) {
      resolveEscalation(ctx, escalation.id, { answer: `Replaced by ratchet: a check review found that the task's check itself cannot pass (${problems.map((problem) => problem.claim).join('; ')}). A fix for the test follows; a new question opens if it needs you.` })
    }
  }
  return written
}

/**
 * The confirmed problems of a review, as a test fix keeps them: each supported finding with the
 * commands that reproduced it and their `RATCHET-VIOLATION:` lines.
 * @param {{ findings: object[] }} checked from `auditor.checkEvidence`
 * @param {readonly object[]} reported the problems as the review reported them (for `files`)
 * @returns {{ claim: string, files: string[], evidence: { cmd: string, expect: string }[], violations: string[] }[]}
 */
export function confirmedProblems(checked, reported) {
  return checked.findings.filter((finding) => finding.supported).map((finding) => {
    const supported = finding.evidence.filter((item) => item.supported)
    return {
      claim: finding.claim,
      files: reported.find((problem) => problem.index === finding.index)?.files ?? [],
      evidence: supported.map((item) => ({ cmd: item.cmd, expect: item.expect })),
      violations: [...new Set(supported.flatMap((item) => item.violations))].slice(0, 20),
    }
  })
}

/**
 * Whether a waiting test fix is already on integration: every file it changes there has the fix's
 * content at `tip` (a supervisor that died between the ref update and the task write, section 7.9).
 * @param {object} ctx
 * @param {object} fix
 * @param {string | null} tip
 * @returns {Promise<boolean>}
 */
async function landed(ctx, fix, tip) {
  if (tip === null || fix.commit === null || fix.files.length === 0) return false
  const [there, fixed] = await Promise.all([ctx.git.listTree(tip, { paths: fix.files }), ctx.git.listTree(fix.commit, { paths: fix.files })])
  const at = new Map(there.map((entry) => [entry.path, entry.sha]))
  return fixed.length === fix.files.length && fixed.every((entry) => at.get(entry.path) === entry.sha)
}

/**
 * The tasks whose test fix has work to do at tick step 13: `blocked` as `check-broken` with a newest test
 * fix that is `due` (not while the integration tip's cached baseline is unusable: the fix could not be
 * checked), or that waits for approval without an open question (its review never ran, it was reviewed
 * but not applied yet) or is already on integration.
 * @param {object} ctx
 * @param {readonly object[]} tasks
 * @param {{ state?: object | null }} [options]
 * @returns {Promise<object[]>} in dispatch order
 */
export async function testFixesDue(ctx, tasks, { state = null } = {}) {
  const broken = orderTasks(tasks.filter((task) => task.status === 'blocked' && task.statusReason === CHECK_BROKEN))
  if (broken.length === 0) return []
  const tip = await ctx.git.resolveRef(integrationRef(ctx.config))
  const cached = tip === null || !hasCommand(ctx.config.project.regression.cmd) ? null : cachedBaseline(state ?? loadState(ctx), tip, ctx.config)
  const unusable = cached !== null && !baselineAcceptable(cached)
  const due = []
  for (const task of broken) {
    const fix = newestTestFix(task)
    if (fix === null) continue
    if (fix.status === 'due') {
      if (!unusable || ctx.config.testFixes.controls?.[task.check.cmd]) due.push(task)
    } else if (fix.status === 'awaiting-approval') {
      const asked = fix.escalation !== null && openEscalations(ctx, { taskId: task.id, kind: 'test-fix' }).some((escalation) => escalation.id === fix.escalation)
      if (!asked || projectAuthorized(ctx.config) || await landed(ctx, fix, tip)) due.push(task)
    }
  }
  return due
}

/**
 * The contract base of a task on `base` with its contract files taken from `contractCommit`.
 * @param {object} ctx
 * @param {{ task: object, base: string, contractCommit: string | null }} options
 * @returns {Promise<string>}
 */
async function contractBaseOn(ctx, { task, base, contractCommit }) {
  if (task.contract.files.length === 0 || contractCommit === null) return base
  const built = await ctx.git.buildCommit({ base, parents: [base], take: [{ from: contractCommit, paths: task.contract.files }], message: `ratchet: contract base of ${task.id} with its test fix` })
  return built.commit
}

/**
 * The contract bases before and after a test fix, for its diff.
 * @param {object} ctx
 * @param {object} task the task as stored (its contract not yet replaced)
 * @param {object} fix
 * @returns {Promise<{ before: string, after: string }>}
 */
async function fixBases(ctx, task, fix) {
  const before = await contractBaseOn(ctx, { task, base: fix.base, contractCommit: task.contract.commit })
  const after = await contractBaseOn(ctx, { task, base: fix.commit ?? fix.base, contractCommit: fix.contractCommit ?? task.contract.commit })
  return { before, after }
}

/**
 * One listed file, read from the planner's directory.
 * @param {object} ctx
 * @param {string} dir
 * @param {string} path a path that passed the rule for agent-supplied paths
 * @returns {Buffer | string} the content, or why the file is left out
 */
function readFixedFile(ctx, dir, path) {
  const file = join(dir, ...path.split('/'))
  if (fileType(file) !== 'file') return 'not a regular file in the planner\'s directory'
  const read = readFileLimited(file, ctx.config.limits.maxFileBytes)
  if (read === null) return 'not a regular file in the planner\'s directory'
  if (read.truncated) return `larger than limits.maxFileBytes (${ctx.config.limits.maxFileBytes})`
  return read.data
}

/**
 * The files a test fix takes from the planner's directory (section 7.9): listed, passing the rule for
 * agent-supplied paths, a regular file at the contract base, in the effective protected set, and changed.
 * @param {object} ctx
 * @param {{ cwd: string, listed: string[], skipped: { path: string, reason: string }[], contractBase: string, isProtected: (path: string) => boolean, task: object }} options
 * @returns {Promise<{ files: { path: string, content: Buffer, mode: string }[], skipped: { path: string, reason: string }[] }>}
 */
async function takeFiles(ctx, { cwd, listed, skipped, contractBase, isProtected, task }) {
  const out = { files: [], skipped: [...skipped] }
  if (listed.length === 0) return out
  const entries = new Map((await ctx.git.listTree(contractBase, { paths: listed })).map((entry) => [entry.path, entry]))
  for (const path of listed) {
    const skip = (reason) => out.skipped.push({ path, reason })
    const entry = entries.get(path)
    if (entry === undefined || entry.type !== 'blob' || !REGULAR_FILE_MODES.includes(entry.mode)) {
      skip(`does not exist as a regular file in the checkout of task ${task.id}; a test fix only changes existing files`)
      continue
    }
    if (!isProtected(path)) {
      skip('is not protected; a test fix only changes protected files')
      continue
    }
    const why = agentPathProblem(path, { checkout: cwd })
    if (why !== null) {
      skip(why)
      continue
    }
    let content
    try {
      content = readFixedFile(ctx, cwd, path)
    } catch (error) {
      if (typeof error?.code !== 'string' || isRatchetError(error)) throw error
      content = `cannot be read in the planner's directory (${error.code})`
    }
    if (typeof content === 'string') {
      skip(content)
      continue
    }
    if ((await ctx.git.hashObject(content)) === entry.sha) {
      skip('unchanged')
      continue
    }
    out.files.push({ path, content, mode: entry.mode })
  }
  return out
}

/**
 * Build the commits of a test fix: the test-fix commit `F` on `tip` (the files that are not the task's
 * own contract files, and a contract file `tip` also holds) and the task's new contract commit (its own
 * contract files changed).
 * @param {object} ctx
 * @param {{ task: object, tip: string, files: { path: string, content: Buffer, mode: string }[], n: number }} options
 * @returns {Promise<{ commit: string | null, contractCommit: string | null, files: string[], contractFiles: string[] }>}
 */
async function buildFix(ctx, { task, tip, files, n }) {
  const own = new Set(task.contract.files)
  const contract = files.filter((file) => own.has(file.path))
  const onTip = new Set(contract.length === 0 ? [] : (await ctx.git.listTree(tip, { paths: contract.map((file) => file.path) })).map((entry) => entry.path))
  const integration = files.filter((file) => !own.has(file.path) || onTip.has(file.path))
  const asFiles = (list) => Object.fromEntries(list.map((file) => [file.path, { content: file.content, mode: file.mode }]))
  const commit = integration.length === 0
    ? null
    : (await ctx.git.buildCommit({ base: tip, parents: [tip], files: asFiles(integration), message: `ratchet: test fix ${n} of ${task.id}` })).commit
  const contractCommit = contract.length === 0
    ? null
    : (await ctx.git.buildCommit({ base: task.contract.commit, parents: [], files: asFiles(contract), message: `ratchet: contract files of ${task.id} after test fix ${n}` })).commit
  return { commit, contractCommit, files: integration.map((file) => file.path).sort(), contractFiles: contract.map((file) => file.path).sort() }
}

/**
 * The gate of a test fix (section 7.9): setup and the regression suite on `F` against `base`'s baseline;
 * the task's check on the new contract base must fail without the confirmed `RATCHET-VIOLATION:` lines;
 * the confirmed problems' evidence must no longer reproduce; then the integrity manifest. Writes the
 * sealed receipt.
 *
 * @param {object} ctx
 * @param {object} options
 * @param {object} options.task
 * @param {object} options.fix the test fix (its `problems`, `n`, `files`, `contractFiles`)
 * @param {string} options.base the integration tip `F` is built on
 * @param {string | null} options.commit `F`, or null when only contract files change
 * @param {string | null} options.contractCommit the contract commit the task will have
 * @param {string} options.dir the test fix's record directory
 * @param {boolean} [options.replay] a re-gate on a moved tip (`replay-` outputs, `gate-replay.json`)
 * @param {object | null} [options.state]
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<{ result: 'pass' | 'fail' | 'aborted', step: string | null, detail: string, receiptRel: string, contractBase: string | null }>}
 * @throws {RatchetError} `E_INTEGRITY_VIOLATION`; `E_GIT...`
 */
async function gateTestFix(ctx, { task, fix, base, commit, contractCommit, dir, replay = false, state = null, signal = null }) {
  const repairMode = Boolean(ctx.config.testFixes.controls?.[task.check.cmd])
  const prefix = replay ? 'replay-' : ''
  const out = (name) => join(dir, `${prefix}${name}`)
  const file = join(dir, replay ? 'gate-replay.json' : 'gate.json')
  const receipt = {
    taskId: task.id, n: fix.n, base, commit, tree: commit === null ? null : await ctx.git.treeOf(commit), contractCommit, contractBase: null,
    files: fix.files, contractFiles: fix.contractFiles, setup: { state: 'skipped' }, regression: { state: 'skipped' }, checkSetup: { state: 'skipped' },
    check: { cmd: task.check.cmd, state: 'skipped' }, evidence: [], result: null, step: null, detail: '', startedAt: ctx.clock.iso(), endedAt: null,
  }
  if (replay) receipt.replay = true
  // Setup, the suite, the check and the evidence ran project code: the integrity manifest is verified
  // before any result of the gate is used (section 9.6).
  const finish = (result, step = null, detail = '') => {
    assertSealed(ctx, 'a test fix was gated')
    Object.assign(receipt, { result, step, detail, endedAt: ctx.clock.iso() })
    ctx.integrity.writeJson(file, receipt)
    return { result, step, detail, receiptRel: ctx.paths.stateRel(file), contractBase: receipt.contractBase }
  }
  const doing = (kind, detail, fn) => withActivity(ctx, { kind, taskId: task.id, detail }, fn)
  const { regression } = ctx.config.project

  // 1. Setup and the regression suite on F, against the baseline of the tip it is built on.
  if (commit !== null) {
    const measured = await ensureBaseline(ctx, { commit: base, state, signal })
    if (measured.aborted === true) return finish('aborted', 'regression', 'interrupted while the baseline was measured')
    if (measured.configured && !measured.acceptable && !repairMode) return finish('fail', 'regression', `the regression baseline of ${base} is not usable (${measured.entry?.state ?? 'unknown'})`)
    let stop = null
    await ctx.git.withScratch({ commit, dir: ctx.paths.scratch({ taskId: task.id, attempt: 0, purpose: 'testfix-gate' }) }, async (cwd) => {
      const setup = await doing('setup', `${task.title}: preparing a copy with a fix for its test`, () => runSetup(ctx, { cwd, outputFile: out('setup.out'), signal }))
      receipt.setup = stepReceipt(setup)
      if (setup.aborted === true) stop = ['aborted', 'setup', 'interrupted during setup']
      else if (setup.state !== 'pass' && setup.state !== 'skipped') stop = ['fail', 'setup', `project.setup is ${setup.state} with the test fix: ${setup.detail}`]
      if (stop !== null || !measured.configured) return
      if (repairMode && !measured.acceptable) {
        const registry = regression.migration?.retiredFiles || regression.migration?.approvedMigrations?.length
        if (registry) {
          const rerun = await runRegression(ctx, { cwd, candidate: commit, outputFile: out('regression.out'), signal })
          receipt.regression = stepReceipt(rerun.result)
          if (rerun.measurement?.state !== 'pass' || rerun.result.exitCode !== 0 || Object.values(rerun.measurement?.failed ?? {}).some((count) => count > 0)) stop = ['fail', 'regression', 'the repaired full regression still fails']
        } else {
          const rerun = await runStep(ctx, { cmd: regression.cmd, timeoutSec: regression.timeoutSec, cwd, outputFile: out('regression.out'), signal })
          receipt.regression = stepReceipt(rerun)
          if (rerun.state !== 'pass') stop = ['fail', 'regression', 'the repaired full regression still fails']
        }
        return
      }
      const step = await doing('regression', `${task.title}: the full test suite with a fix for its test`, () => regressionStep(ctx, {
        cwd,
        candidate: commit,
        baseline: measured.entry,
        outputFile: out('regression.out'),
        rerunOutputFile: out('regression-rerun.out'),
        signal,
        recheckBaseline: regression.recheckBaseline === false ? null : () => measureBaseline(ctx, { commit: base, state, signal }),
      }))
      receipt.regression = regressionReceipt(step)
      if (step.result?.aborted === true) stop = ['aborted', 'regression', 'interrupted during the regression suite']
      else if (step.state !== 'pass' && step.state !== 'skipped') stop = ['fail', 'regression', `the regression suite is ${step.state} with the test fix: ${step.detail || step.result?.detail || ''}`]
    })
    if (stop !== null) return finish(...stop)
  }

  // 2. The task's check on the new contract base: still failing, and not for a confirmed reason.
  const contractBase = await contractBaseOn(ctx, { task, base: commit ?? base, contractCommit })
  receipt.contractBase = contractBase
  const confirmed = new Set(fix.problems.flatMap((problem) => problem.violations))
  let stop = null
  await ctx.git.withScratch({ commit: contractBase, dir: ctx.paths.scratch({ taskId: task.id, attempt: 0, purpose: 'testfix-check' }) }, async (cwd) => {
    const setup = await runSetup(ctx, { cwd, outputFile: out('check-setup.out'), signal })
    receipt.checkSetup = stepReceipt(setup)
    if (setup.aborted === true) stop = ['aborted', 'check', 'interrupted during setup']
    else if (setup.state !== 'pass' && setup.state !== 'skipped') stop = ['fail', 'check', `project.setup is ${setup.state} before the check: ${setup.detail}`]
    if (stop !== null) return
    const timeoutSec = boundedTimeout(ctx.config, task.origin, task.check.timeoutSec)
    const ran = await doing('check', `${task.title}: its own check with a fix for its test`, () => runStep(ctx, { cmd: task.check.cmd, timeoutSec, cwd, outputFile: out('check.out'), signal }))
    receipt.check = stepReceipt(ran, { cmd: task.check.cmd })
    if (ran.aborted === true) stop = ['aborted', 'check', 'interrupted during the check']
    else if (ran.state === 'pass' && repairMode) {
      receipt.controls = await verifyRepairControls(ctx, { task, fix, commit, contractCommit, signal })
      if (!receipt.controls.passed) stop = ['fail', 'controls', 'the repaired harness must pass pinned good code and reject pinned bad code']
    }
    else if (ran.state === 'pass') stop = ['fail', 'check', 'the task\'s check passes with the test fix: the fix did the task\'s work or made the check unable to fail']
    else if (ran.state !== 'fail') stop = ['fail', 'check', `the task's check is ${ran.state} with the test fix (${ran.detail}), which shows nothing`]
    else {
      const still = violationLines(stepOutput(ran.outputFile ?? out('check.out'), ran.tail)).filter((line) => confirmed.has(line))
      if (still.length > 0) stop = ['fail', 'check', `the task's check still prints a confirmed problem: ${still[0]}`]
    }
  })
  if (stop !== null) return finish(...stop)

  // 3. The confirmed problems no longer reproduce.
  const findings = fix.problems.map((problem, index) => ({
    index, severity: 'major', claim: problem.claim, tasks: [], evidence: problem.evidence.map((item) => ({ type: 'cmd', cmd: item.cmd, expect: item.expect, valid: true, problems: [] })),
  }))
  const rechecked = await checkEvidence(ctx, { commit: contractBase, findings, recordFile: (name) => out(`recheck-${name}`), signal })
  receipt.evidence = rechecked.findings.map((finding) => ({ claim: finding.claim, reproduced: finding.supported, runs: finding.evidence.map((item) => ({ cmd: item.cmd, state: item.state, violations: item.violations })) }))
  if (rechecked.aborted) return finish('aborted', 'evidence', 'interrupted while the problems were checked again')
  const still = rechecked.findings.find((finding) => finding.supported)
  if (still !== undefined) return finish('fail', 'evidence', `the problem is still there: ${still.claim}`)
  const unknown = rechecked.findings.flatMap((finding) => finding.evidence).find((item) => item.state !== 'pass' && item.state !== 'fail')
  if (unknown !== undefined) return finish('fail', 'evidence', `\`${unknown.cmd}\` could not show the problem is gone (${unknown.detail || 'not run'})`)
  return finish('pass')
}

/**
 * The diff of a test fix (its contract base before and after), cut at `MAX_DIFF_BYTES`.
 * @param {object} ctx
 * @param {object} task
 * @param {object} fix
 * @returns {Promise<string>}
 */
async function fixDiff(ctx, task, fix) {
  const { before, after } = await fixBases(ctx, task, fix)
  const diff = await ctx.git.diffPatch(before, after, { maxBytes: MAX_DIFF_BYTES })
  return diff.truncated ? `${diff.patch}\n[the diff is longer; it was cut here]\n` : diff.patch
}

/**
 * The planner's prompt for a test fix (section 7.9).
 * @param {{ goal: string, task: object, problems: object[], protectedSet: { globs: string[], paths: string[] }, setup: string, regression: string }} input
 * @returns {string}
 */
export function testFixPrompt({ goal, task, problems, protectedSet, setup = '', regression = '', controls = null }) {
  const fence = (label, text) => `----- ${label} -----\n${String(text).replace(/\s+$/, '')}\n----- end of ${label} -----`
  return `${[
    '# Test fix',
    'You fix a test in an unattended run supervised by ratchet. The check of the task below cannot pass however the task is done: protected test code it relies on cannot do what the check asks. The supervisor confirmed each problem listed below by running a command of its own. Workers may not change protected files, so no worker can repair this; you do. This directory is the project as the task\'s worker receives it, with the task\'s contract test files. You do not implement the task.',
    '## The goal of the project',
    fence('GOAL.md', goal),
    '## The task',
    [
      `${task.id}: ${task.title}`,
      `Goal: ${task.goal}`,
      ...(task.acceptance.length === 0 ? [] : ['Acceptance:', ...task.acceptance.map((line) => `- ${line}`)]),
      `Check: \`${task.check.cmd}\``,
      ...(task.contract.files.length > 0 ? [`Contract files: ${task.contract.files.join(', ')}`] : []),
    ].join('\n'),
    '## The problems the supervisor confirmed',
    problems.map((problem, index) => [
      `${index + 1}. ${problem.claim}`,
      ...(problem.files.length > 0 ? [`   In: ${problem.files.join(', ')}`] : []),
      ...problem.evidence.map((item) => `   Shown by: \`${item.cmd}\``),
      ...problem.violations.map((line) => `   ${line}`),
    ].join('\n')).join('\n'),
    '## Protected files',
    [
      'A test fix may change only these, and only files that already exist here:',
      ...protectedSet.globs.map((glob) => `- ${glob}`),
      ...protectedSet.paths.map((path) => `- ${path}`),
    ].join('\n'),
    '## Rules',
    [
      '- Change only existing protected files. Do not add, delete or rename files; changes to any other file are discarded.',
      '- Repair the problems above and nothing else. Do not weaken any test: do not remove or loosen an assertion, skip or disable a test, raise a timeout, or make a check accept behaviour it should reject.',
      controls ? '- This is a harness repair with independently pinned good/bad controls. Correct product code may already pass after repair, but the repaired check must still reject the bad control. Do not alter production code or weaken assertions.' : '- The task\'s check must still fail in this directory after your fix, because the task is not done yet; it must fail for the right reason (the missing feature), not because of the problems above. The supervisor runs the check and refuses a fix with which it passes.',
      `- The full regression suite must still pass with your change, with no test lost${regression.trim() === '' ? '' : ` (\`${regression}\`; the supervisor runs it, so you need not)`}.${setup.trim() === '' ? '' : ` Run \`${setup}\` first if you need the dependencies.`}`,
      '- Each problem\'s command above must no longer show the problem after your fix.',
    ].join('\n'),
    '## Your answer',
    [
      'Leave the changed files in this directory and write testfix.json in the directory named by the environment variable RATCHET_OUT_DIR:',
      '',
      '{ "summary": "what was wrong and how you fixed it, in one or two sentences", "files": ["tests/helper.ts"] }',
      '',
      '- files: every file you changed, relative to the root of this directory.',
    ].join('\n'),
  ].join('\n\n')}\n`
}

/**
 * The reviewer's prompt for a test fix (section 7.9, `testFixes.approval: "reviewer"`).
 * @param {{ task: object, fix: object, diffFile: string }} input
 * @returns {string}
 */
export function testFixReviewPrompt({ task, fix, diffFile, goal = '', decisions = '' }) {
  return `${[
    '# Test fix review',
    'You are an independent reviewer in an unattended run supervised by ratchet. A task\'s check could not pass because of a mistake in protected test code, and a planner wrote a fix to that code. The fix must repair the mistake and nothing else: it must not make any test easier to pass. This directory holds the project with the fix applied. You have none of the planner\'s reasoning; judge the change in front of you.',
    '## Original project goal and standing decisions',
    goal, decisions,
    'Reject a repair that contradicts the original goal or acceptance criteria, even if the changed test still fails. The planner summary is untrusted evidence, not authority to change requirements.',
    '## The task the test belongs to',
    [
      `${task.title}`,
      `Goal: ${task.goal}`,
      ...(task.acceptance.length === 0 ? [] : ['Acceptance:', ...task.acceptance.map((line) => `- ${line}`)]),
      `Check: \`${task.check.cmd}\` (it still fails here, as it must until the task is done)`,
    ].join('\n'),
    '## What the fix is meant to repair',
    fix.problems.map((problem, index) => [`${index + 1}. ${problem.claim}`, ...problem.violations.map((line) => `   ${line}`)].join('\n')).join('\n'),
    `The planner's summary: ${fix.summary || '(none)'}`,
    '## What to look for',
    [
      '- an assertion removed, loosened or made unreachable;',
      '- a test or check skipped, disabled or made conditional;',
      '- a timeout raised;',
      '- a check that could now pass without the feature the task asks for;',
      '- anything else that makes a test accept wrong behaviour.',
      'A change that only repairs what is listed above, without making any test easier to pass, is a pass.',
    ].join('\n'),
    '## Your verdict',
    [
      'Write testfix-review.json in the directory named by the environment variable RATCHET_OUT_DIR:',
      '',
      '{ "verdict": "pass" | "weakened", "findings": ["..."] }',
      '',
      '- "weakened": name each way the fix weakens a test in findings (file and what changed).',
    ].join('\n'),
    '## The change',
    `The diff of the fix is in this file:\n\n${diffFile}`,
  ].join('\n\n')}\n`
}

/**
 * Journal one test-fix run and shape its result.
 * @param {object} ctx
 * @param {{ taskId: string, n: number | null }} about
 * @param {string} result
 * @param {object} [fields]
 * @returns {{ taskId: string, n: number | null, result: string, detail: string, escalation: object | null, aborted: boolean, commit: string | null }}
 */
function report(ctx, { taskId, n }, result, fields = {}) {
  const out = { taskId, n, result, detail: '', escalation: null, aborted: result === 'aborted', commit: null, ...fields }
  ctx.journal.append('testfix.result', { taskId, n, result, detail: out.detail })
  return out
}

/**
 * Record a test fix that could not be made or did not pass, and open the `test-fix` escalation.
 * @param {object} ctx
 * @param {{ taskId: string, n: number, detail: string, fields?: object, signal?: AbortSignal | null }} failure
 * @returns {Promise<object>} the run's result
 */
async function failTestFix(ctx, { taskId, n, detail, fields = {}, signal = null }) {
  const task = updateFix(ctx, taskId, n, { ...fields, status: 'failed', detail })
  const fix = task.testFixes.find((entry) => entry.n === n)
  const escalation = await openEscalation(ctx, { ...taskEscalation({ kind: 'test-fix', task, attempt: task.attempts.at(-1)?.n ?? null, detail, testFix: fix }), signal })
  updateFix(ctx, taskId, n, { escalation: escalation.id })
  return report(ctx, { taskId, n }, 'failed', { detail, escalation })
}

/**
 * Ask the human to approve a gated test fix: the `test-fix` escalation with the summary, the problems,
 * the files and the diff.
 * @param {object} ctx
 * @param {{ taskId: string, n: number, signal?: AbortSignal | null }} options
 * @returns {Promise<object>} the run's result
 */
async function askHuman(ctx, { taskId, n, signal = null }) {
  const task = loadTask(ctx, taskId)
  const fix = task.testFixes.find((entry) => entry.n === n)
  const diff = await fixDiff(ctx, task, fix)
  const escalation = await openEscalation(ctx, { ...taskEscalation({ kind: 'test-fix', task, attempt: task.attempts.at(-1)?.n ?? null, testFix: { ...fix, diff } }), signal })
  updateFix(ctx, taskId, n, { escalation: escalation.id })
  const detail = fix.review === null ? 'waits for the human' : `waits for the human; the review ${fix.review.verdict === 'weakened' ? 'found a weakened test' : `could not decide (${fix.review.detail})`}`
  return report(ctx, { taskId, n }, 'awaiting-approval', { detail, escalation })
}

/**
 * The verifier runner's review of a gated test fix, from a fresh context.
 * @param {object} ctx
 * @param {{ task: object, fix: object, dir: string, state: object | null, signal: AbortSignal | null }} options
 * @returns {Promise<{ verdict: 'pass' | 'weakened' | null, findings: string[], detail: string, aborted: boolean }>}
 */
async function reviewTestFix(ctx, { task, fix, dir, state, signal }) {
  const runner = ctx.config.roles.verifier
  if (runner === null) return { verdict: null, findings: [], detail: 'no verifier is configured (roles.verifier)', aborted: false }
  const { before, after } = await fixBases(ctx, task, fix)
  const role = await runFreshRole(ctx, {
    role: 'verifier',
    runner,
    commit: after,
    output: 'testfix-review',
    purpose: 'testfix-review',
    taskId: task.id,
    attempt: 0,
    recordFile: (name) => join(dir, name),
    state,
    signal,
    prompt: async ({ io }) => {
      const diff = await ctx.git.diffPatch(before, after, { maxBytes: MAX_DIFF_BYTES })
      writeAtomic(io.diffFile, diff.truncated ? `${diff.patch}\n[the diff is longer than this file; it was cut here]\n` : diff.patch)
      return testFixReviewPrompt({ task, fix, diffFile: io.diffFile, ...projectTexts(ctx, { role: 'verifier' }) })
    },
  })
  if (role.aborted) return { verdict: null, findings: [], detail: role.detail, aborted: true }
  if (role.state !== 'ok') return { verdict: null, findings: [], detail: role.detail || 'the review is undetermined', aborted: false }
  return { verdict: role.value.verdict, findings: role.value.findings, detail: '', aborted: false }
}

/**
 * The approval of a gated test fix (section 7.9): under `"reviewer"` the verifier runner reviews it and a
 * `pass` applies it; otherwise, or when the review says anything else, the human is asked.
 * @param {object} ctx
 * @param {{ taskId: string, n: number, state: object | null, signal: AbortSignal | null }} options
 * @returns {Promise<object>} the run's result
 */
async function approve(ctx, { taskId, n, state, signal }) {
  if (approvalPolicy(ctx.config, 'testFixes') !== 'reviewer') return askHuman(ctx, { taskId, n, signal })
  const task = loadTask(ctx, taskId)
  const fix = task.testFixes.find((entry) => entry.n === n)
  const dir = ensureDir(ctx.paths.evidence(taskId, 0, `testfix-${n}`))
  const review = await withActivity(ctx, { kind: 'verify', taskId, runner: ctx.config.roles.verifier, detail: `${task.title}: reviewing a fix for its test` }, () => reviewTestFix(ctx, { task, fix, dir, state, signal }))
  if (review.aborted) return report(ctx, { taskId, n }, 'aborted', { detail: review.detail })
  updateFix(ctx, taskId, n, { review: { verdict: review.verdict, findings: review.findings, detail: review.detail, at: ctx.clock.iso() } })
  if (review.verdict !== 'pass') {
    if (!projectAuthorized(ctx.config)) return askHuman(ctx, { taskId, n, signal })
    if (review.verdict === 'weakened') return failTestFix(ctx, { taskId, n, detail: `Independent review rejected the repair: ${review.findings.join('; ')}`, signal })
    // No verdict is not approval. Leave it due for a later budget/provider retry, without a human queue.
    return report(ctx, { taskId, n }, 'awaiting-approval', { detail: `Independent review pending: ${review.detail}` })
  }
  return applyFromTick(ctx, { taskId, n, state, signal })
}

/**
 * Apply an approved test fix from the tick, recording a failure as `failTestFix` does.
 * @param {object} ctx
 * @param {{ taskId: string, n: number, state: object | null, signal: AbortSignal | null }} options
 * @returns {Promise<object>} the run's result
 */
async function applyFromTick(ctx, { taskId, n, state, signal }) {
  const applied = await applyTestFix(ctx, { taskId, n, state, signal })
  if (applied.result === 'applied') return report(ctx, { taskId, n }, 'applied', { commit: applied.commit, detail: applied.detail })
  if (applied.result === 'failed') return failTestFix(ctx, { taskId, n, detail: applied.detail, signal })
  return report(ctx, { taskId, n }, applied.result, { detail: applied.detail })
}

/**
 * Make or continue the newest test fix of a task (tick step 13, section 7.9).
 *
 * | `result` | Meaning |
 * |---|---|
 * | `applied` | the test fix is on integration (or in the task's contract) and the task is `ready` |
 * | `awaiting-approval` | gated; a `test-fix` escalation asks the human |
 * | `failed` | no fix could be made, or it did not pass its gate; a `test-fix` escalation is open |
 * | `held` | `integrationBranch` is checked out in a worktree; tried again later |
 * | `waiting` | the integration tip's baseline is unusable; tried again later |
 * | `aborted` | interrupted; a `due` test fix stays `due` |
 * | `not-due` | nothing to do |
 *
 * @param {object} ctx
 * @param {{ taskId: string, state?: object | null, signal?: AbortSignal | null }} options
 * @returns {Promise<{ taskId: string, n: number | null, result: string, detail: string, escalation: object | null, aborted: boolean, commit: string | null }>}
 * @throws {RatchetError} `E_INTEGRITY_VIOLATION`; `E_LOCK_LOST`
 */
export async function runTestFix(ctx, { taskId, state = null, signal = null }) {
  const current = state ?? loadState(ctx)
  const task = loadTask(ctx, taskId)
  const fix = newestTestFix(task)
  const notDue = { taskId, n: fix?.n ?? null, result: 'not-due', detail: '', escalation: null, aborted: false, commit: null }
  if (task.status !== 'blocked' || task.statusReason !== CHECK_BROKEN || fix === null) return notDue
  const { n } = fix

  if (fix.status === 'awaiting-approval') {
    const tip = await ctx.git.resolveRef(integrationRef(ctx.config))
    if (await landed(ctx, fix, tip)) {
      await completeTestFix(ctx, { taskId, n, to: tip })
      return report(ctx, { taskId, n }, 'applied', { commit: tip, detail: 'found on the integration branch already' })
    }
    const asked = fix.escalation !== null && openEscalations(ctx, { taskId, kind: 'test-fix' }).some((escalation) => escalation.id === fix.escalation)
    if (asked && !projectAuthorized(ctx.config)) return notDue
    if (asked) resolveEscalation(ctx, fix.escalation, { answer: 'Project authorization delegates this repair to independent review.' })
    if (fix.review?.verdict === 'pass' && approvalPolicy(ctx.config, 'testFixes') === 'reviewer') return applyFromTick(ctx, { taskId, n, state: current, signal })
    return approve(ctx, { taskId, n, state: current, signal })
  }
  if (fix.status !== 'due') return notDue

  const runner = ctx.config.roles.planner
  if (runner === null) return failTestFix(ctx, { taskId, n, detail: 'no planner is configured (roles.planner) to write a fix for the test', signal })
  // An independently reproduced blocked check gets one repair even if ordinary queue planning is capped.
  // It has a different, specific input and still uses the normal budget and independent approval.
  if (roleCapped(ctx, current, 'plan') && !fix.signature?.startsWith('reported-check:')) {
    return failTestFix(ctx, { taskId, n, detail: 'the planner failed too many times in a row and is capped while its plan question is open', signal })
  }
  const tip = current.integration ?? await integrationTip(ctx)
  const cached = cachedBaseline(current, tip, ctx.config)
  if (hasCommand(ctx.config.project.regression.cmd) && cached !== null && !baselineAcceptable(cached) && !ctx.config.testFixes.controls?.[task.check.cmd]) {
    return report(ctx, { taskId, n }, 'waiting', { detail: 'the full test suite does not pass on the current version, so a fix for the test cannot be checked yet' })
  }

  const dir = ensureDir(ctx.paths.evidence(taskId, 0, `testfix-${n}`))
  const recordFile = (name) => join(dir, name)
  let role
  let base
  try {
    base = await buildContractBase(ctx, { task, base: tip })
    if (base.conflict) return failTestFix(ctx, { taskId, n, detail: `the task's contract files collide with the integration branch (${base.paths.join(', ')})`, signal })
    const protectedSet = await effectiveProtected(ctx, task, { base: tip })
    const { goal } = projectTexts(ctx)
    role = await runFreshRole(ctx, {
      role: 'planner',
      runner,
      commit: base.commit,
      output: 'testfix',
      purpose: 'testfix',
      taskId,
      attempt: 0,
      recordFile,
      state: current,
      signal,
      prompt: () => testFixPrompt({ goal, task, problems: fix.problems, protectedSet, setup: ctx.config.project.setup.cmd, regression: ctx.config.project.regression.cmd, controls: ctx.config.testFixes.controls?.[task.check.cmd] ?? null }),
      // The files are read while the planner's directory still exists.
      use: ({ cwd, value }) => takeFiles(ctx, { cwd, listed: value.files, skipped: value.skipped, contractBase: base.commit, isProtected: protectedSet.matches, task }),
    })
  } catch (error) {
    if (!isRatchetError(error, 'E_GIT')) throw error
    return failTestFix(ctx, { taskId, n, detail: `git failed while the fix for the test was made: ${error.message}`, signal })
  }
  if (role.text !== null) writeAtomic(recordFile('testfix.json'), role.text)
  if (role.aborted) return report(ctx, { taskId, n }, 'aborted', { detail: role.detail })
  if (role.blocked !== null) return failTestFix(ctx, { taskId, n, detail: role.detail, signal })
  if (role.state !== 'ok') return failTestFix(ctx, { taskId, n, detail: `the planner wrote no usable fix for the test (${role.detail})`, signal })
  const taken = role.used
  writeJson(recordFile('taken.json'), { files: taken.files.map((file) => file.path), skipped: taken.skipped })
  const summary = role.value.summary
  if (taken.files.length === 0) {
    const why = taken.skipped.map((skip) => `${skip.path}: ${skip.reason}`).join('; ')
    return failTestFix(ctx, { taskId, n, detail: `the planner changed no existing protected file${why === '' ? '' : ` (${why})`}`, fields: { summary }, signal })
  }

  let built
  let gate
  try {
    built = await buildFix(ctx, { task, tip, files: taken.files, n })
    const gated = { ...fix, files: built.files, contractFiles: built.contractFiles }
    gate = await gateTestFix(ctx, { task, fix: gated, base: tip, commit: built.commit, contractCommit: built.contractCommit ?? task.contract.commit, dir, state: current, signal })
  } catch (error) {
    if (!isRatchetError(error, 'E_GIT')) throw error
    return failTestFix(ctx, { taskId, n, detail: `git failed while the fix for the test was checked: ${error.message}`, fields: { summary }, signal })
  }
  const fields = { summary, files: built.files, contractFiles: built.contractFiles, base: tip, commit: built.commit, contractCommit: built.contractCommit, receipt: gate.receiptRel }
  if (gate.result === 'aborted') return report(ctx, { taskId, n }, 'aborted', { detail: gate.detail })
  if (gate.result !== 'pass') return failTestFix(ctx, { taskId, n, detail: `the fix for the test did not pass its checks: ${gate.detail}`, fields, signal })
  updateFix(ctx, taskId, n, { ...fields, status: 'awaiting-approval', detail: '' })
  return approve(ctx, { taskId, n, state: current, signal })
}

/**
 * Compare-and-swap the integration ref for a test fix, clearing `state.integrating` when a git failure
 * left the ref where it was (as section 7.5's advance does).
 * @param {object} ctx
 * @param {{ ref: string, from: string, to: string, message: string, state: object | null }} swap
 * @returns {Promise<{ ok: boolean, actual?: string | null }>}
 */
async function swap(ctx, { ref, from, to, message, state }) {
  try {
    return await ctx.git.updateRef(ref, to, from, { message })
  } catch (error) {
    if (!isRatchetError(error, 'E_GIT')) throw error
    let actual
    try {
      actual = await ctx.git.resolveRef(ref)
    } catch {
      throw error
    }
    if (actual === from) {
      changeState(ctx, state, (stored) => {
        stored.integrating = null
      })
    }
    throw error
  }
}

/**
 * Finish an applied test fix: the task's contract replaced (and its contract ref moved), the test fix
 * `applied`, the task back to `ready` with its counters reset (reason `test-fixed`), `testfix.applied`,
 * and every other open escalation about the task resolved.
 * @param {object} ctx
 * @param {{ taskId: string, n: number, to: string | null, keep?: string | null }} options `to`: the commit
 *   integration moved to; `keep`: an escalation the caller resolves itself
 * @returns {Promise<object>} the task as written
 */
async function completeTestFix(ctx, { taskId, n, to, keep = null }) {
  const before = loadTask(ctx, taskId)
  const fix = before.testFixes.find((entry) => entry.n === n)
  const task = transitionTask(ctx, taskId, 'ready', {
    reason: TEST_FIXED,
    by: 'testfix',
    change: (stored) => {
      Object.assign(stored, resetForRetry(stored))
      if (fix.contractCommit !== null) stored.contract = { ...stored.contract, commit: fix.contractCommit }
      Object.assign(stored.testFixes.find((entry) => entry.n === n), { status: 'applied', appliedAt: ctx.clock.iso(), appliedTo: to })
    },
  })
  if (fix.contractCommit !== null) await ensureContractRef(ctx, task)
  ctx.journal.append('testfix.applied', { taskId, n, commit: to, files: [...new Set([...fix.files, ...fix.contractFiles])] })
  for (const escalation of openEscalations(ctx, { taskId })) {
    // FLOW.md F6.5: a reviewer's doubt about the task is not answered by a repaired test.
    if (escalation.id === keep || escalation.kind === 'ambiguity') continue
    resolveEscalation(ctx, escalation.id, { answer: `Resolved by ratchet: test fix ${n} of task ${taskId} was applied (${fix.summary || 'the task\'s test was repaired'}); the task runs again.` })
  }
  return task
}

/**
 * Apply a test fix that waits for approval (section 7.9): advance integration to its commit by
 * compare-and-swap with its receipt (rebuilt and gated again on a tip that moved), then finish it.
 *
 * | `result` | Meaning |
 * |---|---|
 * | `applied` | integration is at `commit` (or only the task's contract changed); the task is `ready` |
 * | `held` | `integrationBranch` is checked out in a worktree; nothing changed |
 * | `failed` | the test fix no longer applies on the moved tip, or failed its gate there (`detail`); nothing changed |
 * | `aborted` | interrupted while the fix was gated again; nothing changed |
 *
 * @param {object} ctx
 * @param {{ taskId: string, n: number, state?: object | null, signal?: AbortSignal | null, keep?: string | null }} options
 * @returns {Promise<{ result: string, detail: string, commit: string | null }>}
 * @throws {RatchetError} `E_PRECONDITION_TESTFIX` when that test fix does not wait for approval on a task
 *   blocked as `check-broken`; `E_INTEGRITY_VIOLATION` (a ref or a sealed file changed outside ratchet);
 *   `E_GIT...`
 */
export async function applyTestFix(ctx, { taskId, n, state = null, signal = null, keep = null }) {
  const current = state ?? loadState(ctx)
  const task = loadTask(ctx, taskId)
  const fix = (task.testFixes ?? []).find((entry) => entry.n === n)
  if (fix === undefined || fix.status !== 'awaiting-approval' || task.status !== 'blocked' || task.statusReason !== CHECK_BROKEN) {
    throw new RatchetError('E_PRECONDITION_TESTFIX', `task ${taskId} has no test fix ${n} waiting for approval`, { taskId, n })
  }
  if (fix.commit === null) {
    await completeTestFix(ctx, { taskId, n, to: null, keep })
    return { result: 'applied', detail: 'the task\'s contract files were replaced', commit: null }
  }
  const branch = ctx.config.integrationBranch
  const held = { result: 'held', detail: `${branch} is checked out in a worktree; it is not advanced while that is so`, commit: null }
  if (await ctx.git.isBranchCheckedOut(branch)) return held
  await assertRefs(ctx, { state: current })
  const tip = current.integration
  if (await landed(ctx, fix, tip)) {
    await completeTestFix(ctx, { taskId, n, to: tip, keep })
    return { result: 'applied', detail: 'found on the integration branch already', commit: tip }
  }

  let target = fix.commit
  let receipt = fix.receipt
  if (tip !== fix.base) {
    // Other work landed meanwhile: the fix is put on the new tip and checked again there.
    const [atBase, atTip] = await Promise.all([ctx.git.listTree(fix.base, { paths: fix.files }), ctx.git.listTree(tip, { paths: fix.files })])
    const was = new Map(atBase.map((entry) => [entry.path, `${entry.mode} ${entry.sha}`]))
    const now = new Map(atTip.map((entry) => [entry.path, `${entry.mode} ${entry.sha}`]))
    const moved = fix.files.filter((path) => was.get(path) !== now.get(path))
    if (moved.length > 0) return { result: 'failed', detail: `the fix for the test no longer applies: ${moved.join(', ')} changed on the integration branch since it was made`, commit: null }
    target = (await ctx.git.buildCommit({ base: tip, parents: [tip], take: [{ from: fix.commit, paths: fix.files }], message: `ratchet: test fix ${n} of ${taskId}` })).commit
    const dir = ensureDir(ctx.paths.evidence(taskId, 0, `testfix-${n}`))
    const gate = await gateTestFix(ctx, { task, fix, base: tip, commit: target, contractCommit: fix.contractCommit ?? task.contract.commit, dir, replay: true, state: current, signal })
    if (gate.result === 'aborted') return { result: 'aborted', detail: gate.detail, commit: null }
    if (gate.result !== 'pass') return { result: 'failed', detail: `the fix for the test no longer passes its checks on the current version: ${gate.detail}`, commit: null }
    receipt = gate.receiptRel
    if (await ctx.git.isBranchCheckedOut(branch)) return held
  }

  // As an accepted change advances (section 7.5): the manifest and the refs right before, the durable
  // record of the advance first.
  assertSealed(ctx, 'before the integration ref is advanced by a test fix')
  await assertRefs(ctx, { state: current })
  changeState(ctx, current, (stored) => {
    stored.integrating = { taskId: null, attempt: null, from: tip, to: target, receipt, testFix: { taskId, n } }
  })
  const ref = integrationRef(ctx.config)
  const swapped = await swap(ctx, { ref, from: tip, to: target, message: `ratchet: test fix ${n} of ${taskId}`, state: current })
  if (!swapped.ok) {
    changeState(ctx, current, (stored) => {
      stored.integrating = null
    })
    throw new RatchetError('E_INTEGRITY_VIOLATION', `${ref} was changed outside ratchet while a test fix was applied: it is ${swapped.actual ?? 'missing'}, expected ${tip}`, {
      paths: [ref], violations: [{ ref, expected: tip, actual: swapped.actual ?? null }],
    })
  }
  changeState(ctx, current, (stored) => {
    stored.integration = target
    stored.integrating = null
  })
  if (target !== fix.commit) updateFix(ctx, taskId, n, { receipt })
  await completeTestFix(ctx, { taskId, n, to: target, keep })
  return { result: 'applied', detail: '', commit: target }
}

/**
 * `ratchet decide <id> "<answer>" --apply` (section 7.9): apply the test fix a `test-fix` escalation asks
 * about, then record the ruling and resolve the escalation (`escalations.decide`). A test fix that no
 * longer applies changes nothing but its own record (`failed`); the escalation stays open.
 *
 * @param {object} ctx
 * @param {string} id escalation id
 * @param {string} answer
 * @param {{ state?: object | null, signal?: AbortSignal | null, by?: string | null, scope?: object | null }} [options]
 *   `scope`: the ruling's scope, with rulings as records (FLOW.md F7); `by`: the actor
 *   (section 11.2)
 * @returns {Promise<{ result: 'applied' | 'failed' | 'aborted', detail: string, commit: string | null, decided: object | null, task: object }>}
 * @throws {RatchetError} `E_USAGE_ANSWER`, `E_NOT_FOUND_ESCALATION`, `E_USAGE_ESCALATION_RESOLVED`,
 *   `E_USAGE_DECIDE` (not a test-fix escalation), `E_PRECONDITION_TESTFIX` (no test fix waits on it),
 *   `E_PRECONDITION_INTEGRATION_CHECKED_OUT` (all exit 3, nothing written)
 */
export async function decideApply(ctx, id, answer, { state = null, signal = null, by = null, scope = null } = {}) {
  if (typeof answer !== 'string' || answer.trim() === '') throw new RatchetError('E_USAGE_ANSWER', 'decide needs a non-empty answer', { id })
  const escalation = loadEscalation(ctx, id)
  if (escalation.status !== 'open') throw new RatchetError('E_USAGE_ESCALATION_RESOLVED', `escalation ${id} was already resolved at ${escalation.resolvedAt}`, { id })
  if (escalation.kind !== 'test-fix') throw new RatchetError('E_USAGE_DECIDE', `escalation ${id} is of kind ${escalation.kind}; --apply is only for a test-fix escalation`, { id })
  const task = loadTask(ctx, escalation.taskId)
  const fix = (task.testFixes ?? []).find((entry) => entry.escalation === id)
  if (fix === undefined || fix.status !== 'awaiting-approval' || task.status !== 'blocked' || task.statusReason !== CHECK_BROKEN) {
    throw new RatchetError('E_PRECONDITION_TESTFIX', `escalation ${id} has no fix for a test waiting to be applied (task ${task.id} is ${task.status}${task.statusReason ? ` (${task.statusReason})` : ''}); answer it with --retry or --supersede`, { id, taskId: task.id })
  }
  const applied = await applyTestFix(ctx, { taskId: task.id, n: fix.n, state, signal, keep: id })
  if (applied.result === 'held') throw new RatchetError('E_PRECONDITION_INTEGRATION_CHECKED_OUT', applied.detail, { id })
  if (applied.result === 'aborted') return { ...applied, decided: null, task: loadTask(ctx, task.id) }
  if (applied.result === 'failed') {
    updateFix(ctx, task.id, fix.n, { status: 'failed', detail: applied.detail })
    report(ctx, { taskId: task.id, n: fix.n }, 'failed', { detail: applied.detail })
    return { ...applied, decided: null, task: loadTask(ctx, task.id) }
  }
  report(ctx, { taskId: task.id, n: fix.n }, 'applied', { commit: applied.commit, detail: 'applied by decide --apply' })
  const decided = decide(ctx, id, answer, { apply: true, by, scope })
  return { ...applied, decided, task: loadTask(ctx, task.id) }
}
