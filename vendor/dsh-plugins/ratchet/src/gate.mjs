/**
 * The done gate of DESIGN.md section 7.2: the deterministic decision whether what a worker left in its
 * directory is an accepted change.
 *
 * `runDoneGate` runs steps 1 to 9 in order and stops at the first step that decides an outcome:
 *
 * 1. size limits on the worker's files, then the candidate commit `C`, built by the supervisor with git
 *    plumbing from the worker's directory (never from the directory's own `.git`; RR-28: of its index only
 *    the paths, so that a git-ignored file the worker force-added is taken), and the git-ignored paths
 *    that appeared during the run;
 * 2. tamper: protected paths the worker changed are restored from the contract base (`C'`), or the
 *    candidate is rejected (`limits.onTamper`);
 * 3. scope, symlinks (each resolved against the candidate's own links, as the operating system would),
 *    gitlinks and the size of the change;
 * 4. a clean scratch repository of `C'`;
 * 5. `project.setup`;
 * 6. the task's check, then its extra checks in order, stopping at the first that does not pass. The
 *    verifier-origin checks run in a second scratch repository of `C'` (after setup), the only checkout
 *    their held-out files are ever written into;
 * 7. `project.regression` in the checkout of step 4, which never holds a held-out file, compared with the
 *    baseline of the integration tip, with one re-run before a failure is recorded;
 * 8. attribution of a step that did not pass;
 * 9. the receipt, `gate.json`, written for every run and sealed.
 *
 * `regateReplayed` checks the merged delta and runs steps 4 to 9 for a candidate that was replayed
 * onto a newer integration tip and writes `gate-replay.json`.
 *
 * Feedback for a verifier-origin check carries the acceptance statement it tests and its
 * `RATCHET-VIOLATION:` lines with every held-out file name hidden, never its command, files, output tail
 * or a detail that names a held-out path (sections 7.4 and 8.1).
 *
 * A gate never throws for what a candidate did: the result says so. It throws only for the supervisor's
 * own trouble (a lost lock, an integrity violation, a full disk). A git failure that is not about the
 * candidate is the result `infra` with cause `git`.
 */
import { readFileSync } from 'node:fs'
import { buildContractBase } from './contract.mjs'
import { gateInputs } from './gate-inputs.mjs'
import { withActivity } from './activity.mjs'
import { discoveryScopeProblems, discoveryTaskProblems } from './discovery.mjs'
import { RatchetError, isRatchetError } from './errors.mjs'
import { commandHash, flakyOn, openFlaky, recordFlaky } from './flaky.mjs'
import { ensureDir, readJsonIfExists, removeRecursive, writeAtomic } from './fsx.mjs'
import { heldoutPaths, hideHeldoutNames, runChecks, runSetup, unrunnable } from './gate-checks.mjs'
import { MODE_GITLINK, MODE_SYMLINK, inScope, scopeViolations } from './gate-scope.mjs'
import { matchAny } from './globs.mjs'
import { DEFAULT_EXCLUDE } from './health.mjs'
import { effectiveProtected, loadTasks, wipRef } from './ledger.mjs'
import { missionProblems } from './mission.mjs'
import { preservationStep } from './preservation.mjs'
import { policyOf, profileOf, rewritesTests, writableProtected } from './profiles.mjs'
import { changeLicence } from './protection.mjs'
import {
  ensureBaseline, measureBaseline, regressionDeferred, regressionReceipt, regressionSelected,
  regressionStep, stepReceipt,
} from './regression.mjs'
import { selectedStep } from './selection.mjs'
import { loadState } from './state.mjs'
import { REGRESSION_SUITE, testId } from './test-ids.mjs'
import { migrationCandidatePaths, validateTestMigrations } from './test-migration.mjs'
import { checkOutcome, recordRun, suiteOutcomes } from './test-runs.mjs'

export { HIDDEN_FILE, heldoutPaths, hideHeldoutNames, referenceOf, runChecks, runSetup, writeHeldoutFiles } from './gate-checks.mjs'
export { MAX_LINK_HOPS, symlinkEscapes } from './gate-scope.mjs'

/** The most git-ignored paths a receipt lists (section 7.2 step 1). */
export const MAX_IGNORED = 50

const DETERMINATE = Object.freeze(['pass', 'fail'])

const VIOLATION_PREFIX = 'RATCHET-VIOLATION:'

const MAX_VIOLATION_LINES = 20

const MAX_VIOLATION_LINE_CHARS = 500

const MAX_NAMED_PATHS = 20

/**
 * The git-ignored paths present in a directory, directories collapsed (`node_modules/`). The attempt
 * calls this right after `project.setup` ran in the worker's directory and hands the result to the done
 * gate, which reports what appeared since.
 *
 * @param {object} ctx
 * @param {{ dir: string, base: string }} options `base`: the commit the directory was created from
 * @returns {Promise<string[]>}
 */
export async function listIgnoredPaths(ctx, { dir, base }) {
  return ctx.git.listIgnored({ dir, base })
}

/**
 * Section 7.2 step 8: turn the step results into the gate's result.
 *
 * - check or regression `fail`: `gate-fail`;
 * - a verifier-origin extra check fails while the check passes: `verify-fail` (any other extra check
 *   that fails: `gate-fail`);
 * - a setup that is not `pass`, or a check, extra check or regression that is `undetermined`: `gate-fail`
 *   when the same step was determinate on the reference (the contract base in step 3 of the attempt, or
 *   the baseline), otherwise `infra` with cause `setup` or `gate`. A verifier-origin check that could not
 *   run because the setup of the held-out checkout did not pass (`result.heldoutSetup`) is decided as a
 *   setup;
 * - a suite that failed once and not the same way again: `infra` with cause `gate` (flaky);
 * - a regression step `deferred` to the batched run (section 7.10) counts as passing;
 * - a step that was cut short because the supervisor was interrupted: `aborted`.
 *
 * @param {object} options
 * @param {{ setup: object, check: object | null, extraChecks: { id: string, origin: string, result: object | null }[], regression: object | null }} options.steps
 * @param {{ setup?: string | null, check?: string | null, extraChecks?: Record<string, string> } | null} [options.reference]
 * @param {{ state: string, setup?: string } | null} [options.baseline] the baseline entry of the tip the candidate was built on
 * @returns {{ result: string, cause: string | null, step: string | null, attributed: boolean }} `step` is
 *   `setup`, `check`, `extra:<id>` or `regression`
 */
export function attributeGate({ steps, reference = null, baseline = null }) {
  const decided = (result, step, cause = null, attributed = false) => ({ result, cause, step, attributed })
  const all = [steps.setup, steps.check, ...steps.extraChecks.map((extra) => extra.result), steps.regression?.result]
  if (all.some((result) => result?.aborted === true)) return decided('aborted', null)
  const baselineDeterminate = baseline !== null && DETERMINATE.includes(baseline.state)

  const setupKnown = DETERMINATE.includes(reference?.setup) || baselineDeterminate
  const { setup } = steps
  if (setup.state !== 'skipped' && setup.state !== 'pass') {
    return setupKnown ? decided('gate-fail', 'setup', null, true) : decided('infra', 'setup', 'setup')
  }
  const { check } = steps
  if (check === null) return decided('infra', 'check', 'gate')
  if (check.state === 'fail') return decided('gate-fail', 'check')
  if (check.state !== 'pass') {
    return DETERMINATE.includes(reference?.check) ? decided('gate-fail', 'check', null, true) : decided('infra', 'check', 'gate')
  }
  for (const extra of steps.extraChecks) {
    const step = `extra:${extra.id}`
    if (extra.result === null) return decided('infra', step, 'gate')
    if (extra.result.state === 'pass') continue
    if (extra.result.state === 'fail') return decided(extra.origin === 'verifier' ? 'verify-fail' : 'gate-fail', step)
    if (typeof extra.result.heldoutSetup === 'string') {
      return setupKnown ? decided('gate-fail', step, null, true) : decided('infra', step, 'setup')
    }
    return DETERMINATE.includes(reference?.extraChecks?.[extra.id]) ? decided('gate-fail', step, null, true) : decided('infra', step, 'gate')
  }
  const { regression } = steps
  if (regression === null || regression.state === 'skipped' || regression.state === 'pass' || regression.state === 'deferred') return decided('pass', null)
  if (regression.state === 'fail') return decided('gate-fail', 'regression')
  if (regression.flaky || regression.unusableBaseline) return decided('infra', 'regression', 'gate')
  return baselineDeterminate ? decided('gate-fail', 'regression', null, true) : decided('infra', 'regression', 'gate')
}

/**
 * @param {readonly string[]} paths
 * @returns {string} the paths, comma separated, cut after a few with a count of the rest
 */
function namePaths(paths) {
  if (paths.length <= MAX_NAMED_PATHS) return paths.join(', ')
  return `${paths.slice(0, MAX_NAMED_PATHS).join(', ')} and ${paths.length - MAX_NAMED_PATHS} more`
}

/**
 * The `RATCHET-VIOLATION:` lines of a stored output.
 * @param {string | null} file
 * @returns {string[]}
 */
function violationLines(file) {
  if (file === null) return []
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  return text.split('\n')
    .map((line) => line.replace(/\r$/, '').trimStart())
    .filter((line) => line.startsWith(VIOLATION_PREFIX))
    .slice(0, MAX_VIOLATION_LINES)
    .map((line) => (line.length > MAX_VIOLATION_LINE_CHARS ? `${line.slice(0, MAX_VIOLATION_LINE_CHARS)}...` : line))
}

/**
 * The text the next brief gets for a gate result decided by a command step (section 8.1 item 5). For a
 * verifier-origin check it holds the acceptance statement it tests and the `RATCHET-VIOLATION:` lines of
 * the supervisor's run, with every held-out file name hidden; never the command, the files, the output
 * tail (which can show a held-out file's name and source lines) or a detail naming a held-out path.
 *
 * @param {object} options
 * @param {object} options.ctx
 * @param {object} options.task
 * @param {{ result: string, step: string | null }} options.decision
 * @param {object} options.steps
 * @param {string[]} options.ignored
 * @returns {string}
 */
function stepFeedback({ ctx, task, decision, steps, ignored }) {
  const lines = []
  const tailOf = (result) => (result.tail.trim() === '' ? ['It printed nothing.'] : ['The end of its output:', result.tail.trimEnd()])
  if (decision.step === 'setup') {
    lines.push(`The setup command \`${ctx.config.project.setup.cmd}\` did not pass on your change: ${steps.setup.detail}.`, ...tailOf(steps.setup))
  } else if (decision.step === 'check') {
    lines.push(`The check \`${task.check.cmd}\` did not pass on a clean checkout of your change: ${steps.check.detail}.`, ...tailOf(steps.check))
  } else if (decision.step?.startsWith('extra:')) {
    const extra = steps.extraChecks.find((entry) => `extra:${entry.id}` === decision.step)
    if (extra.origin === 'verifier') {
      const hidden = heldoutPaths(ctx, task)
      const statement = extra.acceptance === null ? null : task.acceptance[extra.acceptance] ?? null
      lines.push(`Extra check ${extra.id} (a hidden check) did not pass on your change: ${hideHeldoutNames(extra.result.detail, hidden)}.`)
      if (statement !== null) lines.push(`It tests this acceptance statement: ${statement}`)
      lines.push(...violationLines(extra.result.outputFile).map((line) => hideHeldoutNames(line, hidden)))
      lines.push('Its command, its files and the rest of its output are not shown.')
    } else {
      lines.push(`The extra check ${extra.id} \`${extra.cmd}\` did not pass on a clean checkout of your change: ${extra.result.detail}.`, ...tailOf(extra.result))
    }
  } else if (decision.step === 'regression') {
    const { regression } = steps
    lines.push(`The regression command \`${ctx.config.project.regression.cmd}\` did not pass on your change: ${regression.detail || regression.result.detail}.`)
    if (regression.comparison?.lost.length > 0) lines.push(`Tests that passed before and do not pass now: ${namePaths(regression.comparison.lost)}.`)
    lines.push(...tailOf(regression.result))
  }
  if (ignored.length > 0) lines.push(ignoredFeedback(task, ignored))
  return lines.join('\n')
}

/**
 * The feedback on git-ignored paths left out of a candidate. RR-28: the ones inside the task's scope (a
 * collapsed directory when the scope reaches into it; every one when the scope is empty) are named again
 * with how such a file becomes part of the change, which the snapshot then keeps.
 * @param {object} task
 * @param {readonly string[]} ignored
 * @returns {string}
 */
function ignoredFeedback(task, ignored) {
  const reaches = (path) => task.scope.length === 0 || matchAny(task.scope, path)
    || (path.endsWith('/') && (task.scope.some((pattern) => pattern.startsWith(path)) || matchAny(task.scope, `${path}x`)))
  const inside = ignored.filter(reaches)
  const sentence = `These paths exist in your working directory but are git-ignored, so they are not part of your change: ${namePaths(ignored)}.`
  if (inside.length === 0) return sentence
  return `${sentence} ${task.scope.length === 0 ? 'If one of them belongs to your change' : `Inside your task's scope: ${namePaths(inside)}. If one of them belongs to your change`}, add that file to your working directory's index with \`git add -f <path>\` (or, when .gitignore is in your scope, give exactly that path a \`!\` exception in .gitignore); a git-ignored file you did not add is never taken.`
}

/**
 * A receipt with every step skipped (section 7.2 step 9).
 * @param {object} options
 * @returns {object}
 */
function blankReceipt({ task, attempt, base, startedAt, replay }) {
  const receipt = {
    taskId: task.id,
    attempt,
    base,
    candidate: null,
    tree: null,
    result: null,
    tamper: [],
    ignored: [],
    changed: { files: 0, lines: 0, bytes: 0 },
    setup: { state: 'skipped' },
    check: { cmd: task.check.cmd, state: 'skipped' },
    extraChecks: task.extraChecks.map((extra) => ({ id: extra.id, origin: extra.origin, state: 'skipped' })),
    regression: { state: 'skipped' },
    startedAt,
    endedAt: null,
  }
  if (replay) receipt.replay = true
  return receipt
}

/**
 * Seal the receipt, journal `gate.result`, and build the gate's return value.
 * @param {object} ctx
 * @param {object} run the gate run so far
 * @param {string} result `pass` or the outcome the gate decided
 * @param {{ cause?: string | null, step?: string | null, feedback?: string | null, detail?: string | null }} [extra]
 * @returns {object} see `runDoneGate`
 */
function finishGate(ctx, run, result, { cause = null, step = null, feedback = null, detail = null } = {}) {
  const { receipt, task, attempt } = run
  receipt.result = result
  if (cause !== null) receipt.cause = cause
  if (step !== null) receipt.step = step
  if (detail !== null) receipt.detail = detail
  receipt.endedAt = ctx.clock.iso()
  const file = ctx.paths.evidence(task.id, attempt, run.replay ? 'gate-replay.json' : 'gate.json')
  ctx.integrity.writeJson(file, receipt)
  const event = { taskId: task.id, attempt, result, tree: receipt.tree }
  if (cause !== null) event.cause = cause
  // FLOW.md F11.8: the time this gate spent testing.
  if (run.testMs !== undefined) event.testMs = run.testMs
  if (run.replay) event.replay = true
  ctx.journal.append('gate.result', event)
  return {
    result,
    cause,
    step,
    feedback,
    detail,
    flags: [...run.flags],
    candidate: receipt.candidate,
    tree: receipt.tree,
    snapshot: run.snapshot,
    tamper: receipt.tamper,
    ignored: receipt.ignored,
    receipt,
    receiptFile: file,
    receiptRel: ctx.paths.stateRel(file),
  }
}

/**
 * Steps 4 to 8 for one candidate commit: clean checkout, setup, check, extra checks, regression,
 * attribution. Fills the receipt's step entries.
 *
 * Verifier-origin checks run in a second scratch repository of the candidate (`runChecks`), so the
 * checkout the regression suite runs in holds the candidate alone, as the baseline's did: no held-out
 * file can be counted, discovered or named by the suite, and nothing of one reaches the feedback through
 * the regression output. The receipt records that checkout's setup as `heldoutSetup`, and in an extra
 * check's entry the `problem` that kept its held-out files out.
 * @param {object} ctx
 * @param {object} run the gate run: `{ task, attempt, receipt, flags, replay, ... }`
 * @param {{ candidate: string, baselineCommit: string, reference: object | null, state: object | null, signal: AbortSignal | null }} options
 * @returns {Promise<{ decision: object, steps: object, baseline: object | null }>}
 */
async function checkCandidate(ctx, run, { candidate, baselineCommit, reference, state, signal }) {
  const { task, attempt, receipt } = run
  const prefix = run.replay ? 'replay-' : ''
  const evidence = (name) => ctx.paths.evidence(task.id, attempt, `${prefix}${name}.out`)
  const steps = { setup: null, check: null, extraChecks: task.extraChecks.map((extra) => ({ ...extra, result: null })), regression: null }
  let baseline = null
  let heldoutSetup = null
  let migration = null
  const scratch = ctx.paths.scratch({ taskId: task.id, attempt, purpose: run.replay ? 'regate' : 'gate' })
  const heldoutCheckout = { commit: candidate, dir: ctx.paths.scratch({ taskId: task.id, attempt, purpose: run.replay ? 'regate-heldout' : 'gate-heldout' }) }
  // Section 9.10: what runs now, for the progress page.
  const doing = (kind, detail, fn) => withActivity(ctx, { kind, taskId: task.id, attempt, detail }, fn)
  // FLOW.md F8.2: only a check with an open record that a person confirmed may be judged on its rerun; any
  // other check fails on its first run, and its rerun only learns. The ledger is read before the candidate's
  // setup runs, and only when its records are as the supervisor sealed them. A task made to find a race
  // (finding `flaky`) gets no rerun at all: its acceptance closes the record.
  const known = flakyOn(ctx.config) && task.finding?.kind !== 'flaky' ? trustedFlaky(ctx) : null
  const flaky = known === null ? null : {
    judgeOnRerun: (checkId, cmd) => {
      const record = known.get(`check:${task.id}:${checkId}`)
      // Confirmed for exactly this command: a check whose command changed since starts unconfirmed.
      return ctx.config.flaky.judge === 'rerun' && record?.confirmed === true && record.confirmedCmd === commandHash(cmd)
    },
    // The rerun in a fresh copy of the candidate, set up anew: a check that only passes warm is not flaky.
    rerunIn: (check) =>
      ctx.git.withScratch({ commit: candidate, dir: ctx.paths.scratch({ taskId: task.id, attempt, purpose: run.replay ? 'regate-rerun' : 'gate-rerun' }) }, async (copy) => {
        ctx.gateInputs.attach(copy)
        const setup = await runSetup(ctx, { cwd: copy, outputFile: evidence('setup-rerun'), signal })
        if (setup.state === 'skipped' || setup.state === 'pass') return check(copy)
        return { ...setup, state: setup.aborted === true ? setup.state : 'undetermined', detail: `the rerun's setup did not pass: ${setup.detail}` }
      }),
  }
  await ctx.git.withScratch({ commit: candidate, dir: scratch }, async (cwd) => {
    ctx.gateInputs.attach(cwd)
    steps.setup = await doing('setup', 'preparing a clean copy to test', () => runSetup(ctx, { cwd, outputFile: evidence('setup'), signal }))
    if (steps.setup.state !== 'skipped' && steps.setup.state !== 'pass') return
    const migrationPaths = await migrationCandidatePaths(ctx, { base: baselineCommit, candidate, contractPaths: task.contract?.files ?? [] })
    migration = await validateTestMigrations(ctx, { cwd, candidate, base: baselineCommit, paths: migrationPaths, signal, verifyRegression: true })
    if (migration.state === 'fail' || migration.state === 'aborted') return
    const series = await doing('check', `${task.title}: its own check`, () => runChecks(ctx, { task, cwd, outputFile: evidence, stopAtFirst: true, heldoutCheckout, signal, flaky }))
    steps.check = series.check
    steps.extraChecks = series.extraChecks
    heldoutSetup = series.heldoutSetup
    if (flaky !== null) recordCheckRuns(ctx, run, steps)
    if (series.check.state !== 'pass' || series.extraChecks.some((extra) => extra.result?.state !== 'pass')) return
    // Section 7.10: under the batched schedule the suite runs on the accepted work, not here, and no
    // baseline is measured for this gate. QUALITY.md Q2: a profile whose proof is "behaviour was kept"
    // faces the suite in its own gate, whatever the schedule.
    if (regressionDeferred(ctx.config) && policyOf(task).regression !== 'gate') {
      // FLOW.md F11.7: the tests this change can break run here; the batch runs them all. Not while the
      // line is known red: then failures here say nothing of this change.
      const failing = (state ?? loadState(ctx)).batch?.failing ?? null
      if (regressionSelected(ctx.config) && failing === null) {
        const io = ensureDir(ctx.paths.io({ taskId: task.id, attempt, purpose: run.replay ? 'regate-select' : 'select' }))
        try {
          const changed = (await ctx.git.diffTree(baselineCommit, candidate)).map((change) => change.path).sort()
          steps.regression = await doing('regression', `${task.title}: the tests its change can break`, () => selectedStep(ctx, {
            cwd, candidate, allowProposed: true, changed, io, base: baselineCommit, protectedGlobs: task.protected, outputFile: evidence('regression'), rerunOutputFile: evidence('regression-rerun'), signal,
          }))
        } finally {
          removeRecursive(io)
        }
        return
      }
      steps.regression = { configured: true, state: 'deferred', flaky: false, differing: [], comparison: null, rerun: null, result: null, tail: '', detail: 'left to the batched run of the full suite' }
      return
    }
    const measured = await ensureBaseline(ctx, { commit: baselineCommit, state, signal })
    if (!measured.configured) return
    baseline = measured.entry
    receipt.baseline = baselineCommit
    if (!measured.acceptable) {
      const detail = `the regression baseline of ${baselineCommit} is not usable (${baseline.state}: ${baseline.detail})`
      steps.regression = {
        configured: true, state: 'undetermined', flaky: false, unusableBaseline: true, differing: [], rerun: null, tail: measured.tail, detail,
        comparison: { state: 'undetermined', passCount: null, baselinePassCount: baseline.passCount, gained: [], lost: [], detail },
        result: { ...unrunnable(ctx.config.project.regression.cmd, detail), aborted: measured.aborted === true },
      }
      return
    }
    steps.regression = await doing('regression', `${task.title}: the full test suite`, () => regressionStep(ctx, {
      cwd,
      candidate,
      allowProposed: true,
      baseline,
      outputFile: evidence('regression'),
      rerunOutputFile: evidence('regression-rerun'),
      signal,
      recheckBaseline: ctx.config.project.regression.recheckBaseline === false ? null : () => measureBaseline(ctx, { commit: baselineCommit, state, signal }),
    }))
    // QUALITY.md Q11: tests an agent rewrote must still catch every planted bug they caught before. A task
    // that rewrites tests always takes the step: without a kill set it is undetermined, never skipped.
    if (steps.regression.state === 'pass' && ((task.preserve ?? []).length > 0 || rewritesTests(ctx.config, task))) {
      const changed = (await ctx.git.diffTree(baselineCommit, candidate)).flatMap((change) => [change.path, ...(change.oldPath ? [change.oldPath] : [])])
      steps.preservation = await doing('check', `${task.title}: do the rewritten tests still catch what they caught`, () => preservationStep(ctx, { task, cwd, changed, signal }))
    }
    // QUALITY.md Q5: a refactoring may only touch code whose tests would notice a mistake in it. The suite
    // passing says nothing about code no test runs.
    if (steps.regression.state === 'pass' && profileOf(task) === 'refactorer') {
      const { health, project } = ctx.config
      const notSource = [...DEFAULT_EXCLUDE, ...health.exclude, ...project.protected, ...task.protected]
      steps.licence = await doing('check', `${task.title}: do the tests protect the code it touched`, () => changeLicence(ctx, {
        base: baselineCommit,
        candidate,
        tasks: loadTasks(ctx),
        isSource: (file) => matchAny(health.include, file) && !matchAny(notSource, file),
        suiteMs: steps.regression.result?.ms ?? null,
        state,
        signal,
      }))
    }
    ctx.gateInputs.verify(cwd)
  })
  recordGateRuns(ctx, { task, attempt, candidate, steps })
  run.testMs = gateTestMs(steps)
  receipt.setup = stepReceipt(steps.setup)
  receipt.check = { ...stepReceipt(steps.check, { cmd: task.check.cmd }), ...(steps.check?.rerun ? { rerun: steps.check.rerun } : {}) }
  receipt.extraChecks = steps.extraChecks.map((extra) => {
    const entry = { id: extra.id, origin: extra.origin, ...stepReceipt(extra.result), ...(extra.result?.rerun ? { rerun: extra.result.rerun } : {}) }
    if (typeof extra.result?.problem === 'string') entry.problem = extra.result.problem
    return entry
  })
  if (heldoutSetup !== null) receipt.heldoutSetup = stepReceipt(heldoutSetup)
  receipt.regression = regressionReceipt(steps.regression)
  if (migration !== null && migration.state !== 'skipped') receipt.testMigration = migration
  if (migration?.state === 'fail' || migration?.state === 'aborted') {
    return { decision: { result: migration.state === 'aborted' ? 'aborted' : 'gate-fail', cause: null, step: 'test-migration', detail: migration.detail }, steps, baseline }
  }
  const decision = attributeGate({ steps, reference, baseline })
  // The proof a profile owes beyond the suite: a test rewrite its kill set (Q11), a refactoring its
  // licence at the change (Q5). A task has one profile, so at most one of the two ran.
  const preservation = steps.preservation ?? null
  const licence = steps.licence ?? null
  if (preservation !== null) receipt.preservation = { state: preservation.state, checked: preservation.checked, lost: preservation.lost, stale: preservation.stale, repeat: preservation.repeat }
  if (licence !== null && licence.state !== 'skipped') {
    receipt.licence = { state: licence.state, minProtection: licence.minProtection, paths: licence.paths, sample: licence.sample, caught: licence.caught, survived: licence.survived, score: licence.score }
  }
  const [step, proof] = preservation !== null ? ['preservation', preservation] : ['licence', licence]
  if (proof === null || decision.result !== 'pass' || proof.state === 'pass' || proof.state === 'skipped') return { decision, steps, baseline }
  // Everything else passed; the proof did not hold, or could not be asked for.
  if (proof.aborted) return { decision: { result: 'aborted', cause: null, step }, steps, baseline }
  return { decision: proof.state === 'fail' ? { result: 'gate-fail', cause: null, step } : { result: 'infra', cause: 'gate', step }, steps, baseline }
}

/**
 * FLOW.md F11.4: what the done gate ran on the candidate, for the test catalogue's statistics: the task's
 * check and extra checks, and the suite per target (a target that failed and passed in the single re-run is
 * one flaky). Records nothing unless the catalogue is on (`recordRun`).
 * @param {object} ctx
 * @param {{ task: object, attempt: number, candidate: string, steps: object }} run
 * @returns {void}
 */
function recordGateRuns(ctx, { task, attempt, candidate, steps }) {
  const ran = (result) => result !== null && result !== undefined && result.state !== 'skipped'
  const checks = []
  if (ran(steps.check)) checks.push({ id: testId.check(task.id), state: checkOutcome(steps.check), ms: steps.check.ms ?? null })
  for (const extra of steps.extraChecks) {
    if (ran(extra.result)) checks.push({ id: testId.check(task.id, extra.id), state: checkOutcome(extra.result), ms: extra.result.ms ?? null })
  }
  recordRun(ctx, { by: 'gate', task: task.id, attempt, commit: candidate, outcomes: checks })
  const suite = steps.regression
  if (suite?.measurement) {
    // A selected run says nothing of the targets it did not run (FLOW.md F11.4: unseen counts full runs only).
    const full = suite.selection === undefined || suite.selection.all === true
    recordRun(ctx, { by: 'gate', task: task.id, attempt, commit: candidate, suite: REGRESSION_SUITE, full, ms: suite.result?.ms ?? null, outcomes: suiteOutcomes(REGRESSION_SUITE, suite.measurement, suite.rerunMeasurement) })
  }
}

/**
 * FLOW.md F11.8: how long the done gate spent testing, for `ratchet flow`: the task's checks, and the suite
 * (its re-run included) whether it ran whole or selected.
 * @param {object} steps
 * @returns {{ checks: number, suite: number }} milliseconds
 */
function gateTestMs(steps) {
  const ms = (result) => (Number.isFinite(result?.ms) ? Math.round(result.ms) : 0)
  const suite = steps.regression
  return {
    checks: ms(steps.check) + steps.extraChecks.reduce((sum, extra) => sum + ms(extra.result), 0),
    suite: ms(suite?.result) + (Number.isFinite(suite?.rerunMs) ? Math.round(suite.rerunMs) : 0),
  }
}

/**
 * Turn the outcome of `checkCandidate` into the gate's result: flags, the flaky journal entry, feedback.
 * @param {object} ctx
 * @param {object} run
 * @param {{ decision: object, steps: object }} checked
 * @returns {object} see `runDoneGate`
 */
function concludeChecks(ctx, run, { decision, steps }) {
  const { task, attempt, receipt } = run
  if (decision.result === 'pass') return finishGate(ctx, run, 'pass')
  if (decision.result === 'aborted') return finishGate(ctx, run, 'aborted', { detail: 'the supervisor was interrupted while the gate ran' })
  if (decision.step === 'preservation' || decision.step === 'licence') {
    const { feedback } = steps[decision.step]
    const detail = feedback !== null ? feedback.split('\n')[0]
      : `the ${decision.step} step could not be decided: ${steps[decision.step].detail ?? 'a test command did not finish or could not run'}`
    return finishGate(ctx, run, decision.result, { cause: decision.cause, step: decision.step, feedback, detail })
  }
  if (decision.step === 'test-migration') return finishGate(ctx, run, decision.result, { step: decision.step, detail: decision.detail, feedback: decision.detail })
  if (decision.step === 'regression' && steps.regression.flaky) {
    run.flags.push('flaky')
    ctx.journal.append('gate.flaky', { taskId: task.id, attempt, differing: steps.regression.differing, first: steps.regression.comparison.lost, second: steps.regression.rerun.lost, ...(steps.regression.baselineFailsNow ? { baselineFailsNow: true } : {}) })
    // FLOW.md F8.2: the suite's verdict is unchanged; with the ledger on, each test it names is an occurrence.
    if (flakyOn(ctx.config)) {
      // A TAP line without a description names no test: it counts as the whole suite, `*`.
      const names = [...new Set(steps.regression.differing.map((name) => (name.trim() === '' ? '*' : name)))]
      for (const name of names.length > 0 ? names : ['*']) {
        recordFlaky(ctx, { id: `suite:${REGRESSION_SUITE}:${name}`, taskId: task.id, attempt, output: steps.regression.tail ?? '', area: task.area ?? null })
      }
    }
  }
  const learned = learnedLine(steps)
  const feedback = `${stepFeedback({ ctx, task, decision, steps, ignored: receipt.ignored })}${learned}`
  const detail = feedback.split('\n')[0]
  return finishGate(ctx, run, decision.result, { cause: decision.cause, step: decision.step, feedback, detail })
}

/**
 * The open flaky records, when the ledger is as the supervisor sealed it (FLOW.md F8.2); an empty map when a
 * file under `flaky/` is not, so that no planted record can let a rerun decide. The supervisor halts on that
 * violation after the gate, as for any other.
 * @param {object} ctx
 * @returns {Map<string, object>}
 */
function trustedFlaky(ctx) {
  const violations = ctx.integrity.verify({ restore: false }).paths.filter((path) => path.startsWith('flaky/'))
  if (violations.length === 0) return openFlaky(ctx)
  ctx.log('warn', `the flaky ledger is not as sealed (${violations.join(', ')}): no rerun decides in this gate`)
  return new Map()
}

/**
 * Record each check that failed and then passed (FLOW.md F8.2): an occurrence, never a clean pass, and the
 * try's flags (`flaky`; `accepted-after-rerun` when the rerun decided it). Lock holder: the gate runs in the cycle.
 * @param {object} ctx
 * @param {object} run
 * @param {{ check: object | null, extraChecks: object[] }} steps
 */
function recordCheckRuns(ctx, run, steps) {
  const { task, attempt } = run
  const runs = [['main', steps.check], ...steps.extraChecks.map((extra) => [extra.id, extra.result])]
  for (const [checkId, result] of runs) {
    if (result?.rerun?.second.state !== 'pass') continue
    recordFlaky(ctx, { id: `check:${task.id}:${checkId}`, taskId: task.id, attempt, output: result.firstTail ?? '', rerunOutput: result.secondTail ?? '', area: task.area ?? null })
    if (!run.flags.includes('flaky')) run.flags.push('flaky')
    if (result.acceptedAfterRerun && !run.flags.includes('accepted-after-rerun')) run.flags.push('accepted-after-rerun')
  }
}

/**
 * The sentence a failing try's feedback gets when one of its checks failed and then passed (FLOW.md F8.2):
 * the try still failed on that check's first run.
 * @param {{ check: object | null, extraChecks: object[] }} steps
 * @returns {string}
 */
function learnedLine(steps) {
  const runs = [['its own check', steps.check], ...steps.extraChecks.map((extra) => [`extra check ${extra.id}`, extra.result])]
  const learned = runs.filter(([, result]) => result?.rerun?.second.state === 'pass' && !result.acceptedAfterRerun).map(([name]) => name)
  if (learned.length === 0) return ''
  return `\n\nNote: ${learned.join(' and ')} failed and then passed when the supervisor ran it again. That does not count as a pass: the check is recorded as flaky (FLOW.md F8). Make it pass on the first run.`
}

/**
 * Point the attempt's wip branch at a commit, whatever it pointed at before.
 * @param {object} ctx
 * @param {string} ref
 * @param {string} commit
 * @returns {Promise<void>}
 */
async function setWipRef(ctx, ref, commit) {
  for (let tries = 0; tries < 3; tries += 1) {
    const current = await ctx.git.resolveRef(ref)
    if (current === commit) return
    if ((await ctx.git.updateRef(ref, commit, current, { message: 'ratchet: candidate' })).ok) return
  }
  throw new RatchetError('E_GIT_REF_MOVED', `${ref} keeps changing under the gate`, { ref })
}

/** Test stewards can edit their assigned tests. A replacement of a protected parent counts too. */
function protectedChanges(task, snapshotChanges, protectedSet) {
  const added = new Set(snapshotChanges.filter((change) => change.status === 'A').map((change) => change.path))
  const mayWrite = writableProtected(task, (path) => !added.has(path))
  const tampered = new Set(snapshotChanges.filter((change) => protectedSet.matches(change.path) && !mayWrite(change.path)).map((change) => change.path))
  const removedProtected = snapshotChanges.filter((change) => change.status === 'D' && tampered.has(change.path)).map((change) => change.path)
  for (const change of snapshotChanges) {
    // A file or link of the candidate that sits where a protected path of the contract base had a directory.
    if (change.status !== 'D' && removedProtected.some((path) => path.startsWith(`${change.path}/`))) tampered.add(change.path)
  }
  return tampered
}

/** Compare the exact tree under review with the current tip plus the approved contract files.
 * diffTree disables rename detection, so both ends of a move and every new copy are checked.
 */
async function validateDelta(ctx, run, { base, candidate, protectedSet }) {
  const { task, attempt, receipt } = run
  const { limits } = ctx.config
  const changes = await ctx.git.diffTree(base, candidate)
  const stat = await ctx.git.numstat(base, candidate)
  const present = changes.filter((change) => change.status !== 'D').map((change) => change.path)
  const entries = present.length ? await ctx.git.listTree(candidate, { paths: present }) : []
  const bytes = entries.reduce((sum, entry) => sum + (entry.size ?? 0), 0)
  receipt.changed = { files: changes.length, lines: stat.added + stat.deleted, bytes }
  if (!run.replay) writeAtomic(ctx.paths.evidence(task.id, attempt, 'diff.patch'), (await ctx.git.diffPatch(base, candidate)).patch)
  const violations = await scopeViolations(ctx, { task, base, candidate, changes, protectedSet })
  if (run.replay) {
    const outside = discoveryScopeProblems(ctx, task, changes.map((change) => change.path))
    if (outside.length) {
      return finishGate(ctx, run, 'scope-violation', { step: 'element', detail: 'outside the approved element scope', feedback: 'Keep work inside the approved element scope.' })
    }
    for (const path of protectedChanges(task, changes, protectedSet)) {
      violations.push({ path, why: 'a protected path' })
    }
  }
  if (violations.length > 0) {
    const feedback = `scope-violation: the attempt changed paths it may not change: ${namePaths(violations.map((violation) => `${violation.path} (${violation.why})`))}.`
    return finishGate(ctx, run, 'scope-violation', { step: 'scope', feedback, detail: feedback })
  }
  if (changes.length > limits.maxChangedFiles || receipt.changed.lines > limits.maxChangedLines) {
    const feedback = `too-large: the change touches ${changes.length} files (limit ${limits.maxChangedFiles}) and ${receipt.changed.lines} added plus deleted lines (limit ${limits.maxChangedLines}).`
    return finishGate(ctx, run, 'too-large', { step: 'size', feedback, detail: feedback })
  }
  if (bytes > limits.maxChangedBytes || entries.some((entry) => entry.size > limits.maxFileBytes)) {
    const feedback = 'too-large: the candidate exceeds the total or per-file byte limit.'
    return finishGate(ctx, run, 'too-large', { step: 'size', feedback, detail: feedback })
  }
  return null
}

/** The input guard is private to this evaluation. Baselines and other concurrent gates use their own copies. */
async function evaluateCandidate(ctx, run, options) {
  const inputs = await gateInputs(ctx, run.receipt.tree)
  try {
    const checks = await checkCandidate({ ...ctx, gateInputs: inputs }, run, options)
    return concludeChecks(ctx, run, checks)
  } catch (error) {
    if (!isRatchetError(error, 'E_GATE_INPUTS')) throw error
    return finishGate(ctx, run, 'gate-fail', { step: 'inputs', feedback: error.message, detail: error.message })
  } finally {
    inputs.cleanup()
  }
}

/**
 * The done gate (section 7.2). Run it on the worker's directory after the run, however the run ended.
 *
 * @param {object} ctx
 * @param {object} options
 * @param {object} options.task the task record
 * @param {number} options.attempt the attempt number
 * @param {string} options.dir the worker's directory
 * @param {string} options.base `B`: the integration tip the attempt was built on
 * @param {string} options.contractBase `CB`: `B` plus the task's contract files (`B` itself without any)
 * @param {readonly string[] | null} [options.ignoredBefore] the `listIgnoredPaths` listing taken after setup
 * @param {{ setup?: string, check?: string, extraChecks?: Record<string, string> } | null} [options.reference]
 *   the states of the same steps on `CB` in step 3 of this attempt (`contract.readmit(...).reference`)
 * @param {object[] | null} [options.tasks] every task of the ledger (default: read from disk)
 * @param {object | null} [options.state] the caller's state document; a baseline measured here is cached in it too
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<{ result: string, cause: string | null, step: string | null, feedback: string | null, detail: string | null, flags: string[], candidate: string | null, tree: string | null, snapshot: string | null, tamper: string[], ignored: string[], receipt: object, receiptFile: string, receiptRel: string }>}
 *   `result` is `pass` or one of `no-change`, `gate-fail`, `tamper-reject`, `scope-violation`,
 *   `too-large`, `verify-fail`, `infra` (with `cause` `setup`, `gate` or `git`), `aborted`. `candidate`
 *   is the commit later steps and acceptance use (`C'`), null when none was built; `snapshot` is `C`.
 *   `flags` are task flags the caller must add (`tamper`, `flaky`). `feedback` is the text for the next
 *   brief. `receiptRel` is the state-relative path for `accepted.receipt`
 */
export async function runDoneGate(ctx, { task, attempt, dir, base, contractBase, ignoredBefore = null, reference = null, tasks = null, state = null, signal = null }) {
  const { limits } = ctx.config
  const run = { task, attempt, replay: false, flags: [], snapshot: null, receipt: blankReceipt({ task, attempt, base: contractBase, startedAt: ctx.clock.iso(), replay: false }) }
  const { receipt } = run
  try {
    const alignment = [...missionProblems(ctx, task), ...discoveryTaskProblems(ctx, task, { dispatch: true })]
    if (alignment.length) return finishGate(ctx, run, 'scope-violation', { step: 'mission', feedback: alignment.join('; '), detail: alignment.join('; ') })
    // Step 1: size, snapshot, ignored paths.
    const sizes = await ctx.git.changedFileSizes({ dir, base: contractBase })
    const oversize = sizes.files.filter((file) => file.bytes > limits.maxFileBytes)
    if (oversize.length > 0 || sizes.totalBytes > limits.maxChangedBytes) {
      receipt.changed = { files: sizes.files.length, lines: 0, bytes: sizes.totalBytes }
      const largest = [...sizes.files].sort((a, b) => b.bytes - a.bytes).slice(0, MAX_NAMED_PATHS)
      const feedback = oversize.length > 0
        ? `too-large: these files are larger than the limit of ${limits.maxFileBytes} bytes per file: ${namePaths(oversize.map((file) => `${file.path} (${file.bytes} bytes)`))}. Nothing was taken from your working directory.`
        : `too-large: the changed files total ${sizes.totalBytes} bytes, more than the limit of ${limits.maxChangedBytes}. The largest: ${namePaths(largest.map((file) => `${file.path} (${file.bytes} bytes)`))}. Nothing was taken from your working directory.`
      return finishGate(ctx, run, 'too-large', { step: 'size', feedback, detail: feedback })
    }
    let snapshot
    try {
      snapshot = await ctx.git.snapshot({ dir, parent: contractBase, message: `ratchet: candidate of ${task.id} attempt ${attempt}` })
    } catch (error) {
      const paths = error?.details?.paths ?? []
      if (isRatchetError(error, 'E_GIT_EMBEDDED_REPO')) {
        const feedback = `scope-violation: the working directory contains a nested git repository, which cannot be part of a change: ${namePaths(paths)}.`
        return finishGate(ctx, run, 'scope-violation', { step: 'snapshot', feedback, detail: feedback })
      }
      if (isRatchetError(error, 'E_GIT_UNREADABLE')) {
        const feedback = `gate-fail: these files in the working directory could not be read, so no candidate could be built: ${namePaths(paths)}.`
        return finishGate(ctx, run, 'gate-fail', { step: 'snapshot', feedback, detail: feedback })
      }
      throw error
    }
    run.snapshot = snapshot.commit
    receipt.candidate = snapshot.commit
    receipt.tree = snapshot.tree
    const ref = wipRef(task.id, attempt)
    await setWipRef(ctx, ref, snapshot.commit)
    // RR-28: the ignored files the worker force-added are in the snapshot, so they are listed against it and
    // are not reported as left out; a path inside a directory that was ignored after setup was there before.
    if ((snapshot.forced ?? []).length > 0) receipt.forceAdded = snapshot.forced.slice(0, MAX_IGNORED)
    const before = new Set(ignoredBefore ?? [])
    const wasBefore = (path) => before.has(path) || path.split('/').slice(0, -1).some((_, end, parts) => before.has(`${parts.slice(0, end + 1).join('/')}/`))
    receipt.ignored = (await ctx.git.listIgnored({ dir, base: snapshot.commit })).filter((path) => !wasBefore(path)).slice(0, MAX_IGNORED)
    if (!snapshot.changed) {
      const feedback = 'no-change: the attempt ended without any change to tracked or new files.'
        + (receipt.ignored.length > 0 ? ` ${ignoredFeedback(task, receipt.ignored)}` : '')
      return finishGate(ctx, run, 'no-change', { step: 'snapshot', feedback, detail: feedback })
    }

    // Step 2: tamper.
    const protectedSet = await effectiveProtected(ctx, task, { base, tasks })
    const snapshotChanges = await ctx.git.diffTree(contractBase, snapshot.commit)
    const outsideElement = discoveryScopeProblems(ctx, task, snapshotChanges.flatMap((c) => [c.path, ...(c.oldPath ? [c.oldPath] : [])]))
    if (outsideElement.length) return finishGate(ctx, run, 'scope-violation', { step: 'element', detail: 'outside the approved element: ' + outsideElement.join(', '), feedback: 'Keep work inside the approved element scope.' })
    const tampered = protectedChanges(task, snapshotChanges, protectedSet)
    let candidate = snapshot.commit
    if (tampered.size > 0) {
      receipt.tamper = [...tampered].sort()
      run.flags.push('tamper')
      ctx.journal.append('gate.tamper', { taskId: task.id, attempt, paths: receipt.tamper, action: limits.onTamper })
      if (limits.onTamper === 'reject') {
        const feedback = `tamper-reject: the attempt changed protected paths, which no worker may change: ${namePaths(receipt.tamper)}.`
        return finishGate(ctx, run, 'tamper-reject', { step: 'tamper', feedback, detail: feedback })
      }
      const restored = await ctx.git.buildCommit({
        base: snapshot.commit,
        parents: [contractBase],
        take: [{ from: contractBase, paths: receipt.tamper }],
        message: `ratchet: candidate of ${task.id} attempt ${attempt}, protected paths restored`,
      })
      candidate = restored.commit
      receipt.candidate = restored.commit
      receipt.tree = restored.tree
      await setWipRef(ctx, ref, restored.commit)
      if (restored.tree === await ctx.git.treeOf(contractBase)) {
        const feedback = `no-change: the attempt changed only protected paths, which were restored: ${namePaths(receipt.tamper)}. Nothing else was changed.`
        return finishGate(ctx, run, 'no-change', { step: 'tamper', feedback, detail: feedback })
      }
    }

    // Step 3a (limits.onStrayFiles "drop"): a regular file the attempt added outside a non-empty scope,
    // and not forbidden, is a worker's scratch file (a probe script, a screenshot). It is removed from the
    // candidate and the attempt is flagged, instead of failing it for scope. Removing can only make the
    // checks stricter: a change that needs the file fails its checks without it. Changes to existing
    // files outside the scope, forbidden paths, symlinks and gitlinks stay scope violations.
    // With limits.onOutOfScope "restore", changes to existing regular files outside the scope (a
    // worker's housekeeping in a shared notes file, say) are undone the same way, for the same reason.
    const restoreExisting = limits.onOutOfScope === 'restore'
    if ((limits.onStrayFiles === 'drop' || restoreExisting) && task.scope.length > 0) {
      const regular = (mode) => mode !== MODE_SYMLINK && mode !== MODE_GITLINK
      const strays = (await ctx.git.diffTree(contractBase, candidate))
        .filter((change) => (change.status === 'A' && limits.onStrayFiles === 'drop' && regular(change.newMode))
          || (restoreExisting && (change.status === 'M' || change.status === 'D') && regular(change.oldMode) && (change.status === 'D' || regular(change.newMode))))
        .filter((change) => !inScope(task, change.path, protectedSet) && !matchAny(limits.forbiddenPaths, change.path))
        .map((change) => change.path)
        .sort()
      if (strays.length > 0) {
        const dropped = await ctx.git.buildCommit({
          base: candidate,
          parents: [contractBase],
          take: [{ from: contractBase, paths: strays }],
          message: `ratchet: candidate of ${task.id} attempt ${attempt}, changes outside the scope undone`,
        })
        candidate = dropped.commit
        receipt.candidate = dropped.commit
        receipt.tree = dropped.tree
        receipt.strays = strays
        run.flags.push('strays')
        await setWipRef(ctx, ref, dropped.commit)
        ctx.journal.append('gate.strays', { taskId: task.id, attempt, paths: strays })
        if (dropped.tree === await ctx.git.treeOf(contractBase)) {
          const feedback = `no-change: the attempt only changed files outside the task scope, and those changes were undone: ${namePaths(strays)}.`
          return finishGate(ctx, run, 'no-change', { step: 'scope', feedback, detail: feedback })
        }
      }
    }

    const refusal = await validateDelta(ctx, run, { base: contractBase, candidate, protectedSet })
    if (refusal) return refusal
    return await evaluateCandidate(ctx, run, { candidate, baselineCommit: base, reference, state, signal })
  } catch (error) {
    if (!isRatchetError(error, 'E_GIT')) throw error
    return finishGate(ctx, run, 'infra', { cause: 'git', step: 'git', detail: error.message })
  }
}

/**
 * Gate a candidate that was replayed onto a newer integration tip (section 7.5): steps 4 to 9 of the
 * done gate on `candidate` against the baseline of `base`, with the receipt written to
 * `gate-replay.json` and the command output to `replay-*.out`.
 *
 * A merge can move edits to different paths. Reconstruct the approved contract on the new tip and
 * check the actual result before running any project command. Never repair a replay in place.
 *
 * @param {object} ctx
 * @param {object} options
 * @param {object} options.task
 * @param {number} options.attempt
 * @param {string} options.candidate `C''`: the replayed change as one commit on `base`
 * @param {string} options.base `X`: the integration tip the change was replayed onto
 * @param {object | null} [options.reference] as for `runDoneGate`
 * @param {object | null} [options.state]
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<object>} as `runDoneGate`; `result` is `pass`, `gate-fail`, `verify-fail`, `scope-violation`,
 *   `too-large`, `infra` or `aborted`
 */
export async function regateReplayed(ctx, { task, attempt, candidate, base, reference = null, state = null, signal = null }) {
  const run = { task, attempt, replay: true, flags: [], snapshot: null, receipt: blankReceipt({ task, attempt, base, startedAt: ctx.clock.iso(), replay: true }) }
  const { receipt } = run
  try {
    const alignment = [...missionProblems(ctx, task), ...discoveryTaskProblems(ctx, task, { dispatch: true })]
    if (alignment.length) return finishGate(ctx, run, 'scope-violation', { step: 'mission', feedback: alignment.join('; '), detail: alignment.join('; ') })
    receipt.candidate = candidate
    receipt.tree = await ctx.git.treeOf(candidate)
    const contract = await buildContractBase(ctx, { task, base })
    if (contract.conflict) {
      return finishGate(ctx, run, 'scope-violation', { step: 'scope', feedback: contract.detail, detail: contract.detail })
    }
    const protectedSet = await effectiveProtected(ctx, task, { base })
    const refusal = await validateDelta(ctx, run, { base: contract.commit, candidate, protectedSet })
    if (refusal) return refusal
    return await evaluateCandidate(ctx, run, { candidate, baselineCommit: base, reference, state, signal })
  } catch (error) {
    if (!isRatchetError(error, 'E_GIT')) throw error
    return finishGate(ctx, run, 'infra', { cause: 'git', step: 'git', detail: error.message })
  }
}

/**
 * Read a receipt by its state-relative path.
 * @param {object} ctx
 * @param {string} rel for example `evidence/T0001/2/gate.json`
 * @returns {object | null} null when the file does not exist
 */
export function readReceipt(ctx, rel) {
  return readJsonIfExists(ctx.paths.fromStateRel(rel), null)
}

/** The states a step of a passing receipt can have; `deferred` only for the regression step (section 7.10). */
const PASSING_STEP_STATES = Object.freeze(['pass', 'skipped'])

/**
 * Whether a receipt allows a commit with this tree to be integrated: it passed, for exactly this tree
 * (section 7.2: "a receipt is valid only for its tree"), and none of its steps says otherwise: each one
 * passed or was skipped, and the regression step may also have been deferred to the batched run
 * (section 7.10).
 * @param {object | null} receipt
 * @param {string} tree
 * @returns {boolean}
 */
export function receiptCovers(receipt, tree) {
  if (receipt === null || typeof receipt !== 'object' || receipt.result !== 'pass' || typeof tree !== 'string' || receipt.tree !== tree) return false
  const passing = (entry, also = []) => entry === undefined || entry === null || [...PASSING_STEP_STATES, ...also].includes(entry.state)
  if (!passing(receipt.setup) || !passing(receipt.check) || !passing(receipt.regression, ['deferred'])) return false
  return !Array.isArray(receipt.extraChecks) || receipt.extraChecks.every((entry) => passing(entry))
}
