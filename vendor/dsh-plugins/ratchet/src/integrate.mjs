import { reachableAcceptances } from './acceptance-history.mjs'
import { isObject } from './records.mjs'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { migrationBaselineProblem, migrationCandidatePaths, validateTestMigrations } from './test-migration.mjs'
/**
 * Integration (DESIGN.md section 7.5): moving a gated, verified candidate onto the integration branch.
 *
 * - `integrateCandidate` advances the branch by compare-and-swap. When the tip is still the commit the
 *   candidate was built on, the candidate itself becomes the tip. Otherwise the candidate's change is
 *   applied as one commit on the new tip without a checkout (a `parallel.appendOnlyPaths` file both added to is
 *   merged as appends, `append-only.mjs`), that commit is gated again
 *   (`gate-replay.json`), an `improve` task's metric is measured again, and only then does the branch move.
 * - Around the ref update the supervisor keeps a durable record, `state.integrating`, so that a crash at
 *   any point is repaired by `reconcileIntegration` on the next tick: the acceptance is completed when
 *   the ref already moved, and forgotten when it did not.
 * - `checkRefs` is the ref check of tick step 3 and of every advance; `checkInvariant` is the invariant
 *   that must hold after every tick.
 * - `syncMain` is `ratchet sync`: merge `mainBranch` into integration without a checkout, behind setup
 *   and regression.
 * - `advanceRevert` moves the branch to the revert commit of a batched full-suite run (section 7.10) the
 *   same way, and returns the tasks it reverted to `ready`; reconciliation completes it after a crash.
 *
 * Nothing here checks anything out in the project repository or writes a ref outside `ratchet/`.
 */
import { mergeTreeAppending } from './append-only.mjs'
import { buildContractBase } from './contract.mjs'
import { RatchetError, isRatchetError } from './errors.mjs'
import { assertSealed } from './escalations.mjs'
import { writeJson } from './fsx.mjs'
import { readReceipt, receiptCovers, regateReplayed, runSetup } from './gate.mjs'
import { TASK_REF_PREFIX, areaOfTaskId, integrationRef, loadTask, loadTasks, newAttemptRecord, taskRef, transitionTask, withAttempt } from './ledger.mjs'
import { areasBetween } from './areas.mjs'
import { runMetricGate } from './metricgate.mjs'
import { changeState, measureBaseline } from './regression.mjs'
import { loadState } from './state.mjs'

async function migrationOnCommit(ctx, { candidate, base = null, paths, signal }) {
  const active = loadState(ctx).testMigrationProtection
  if (active?.enabled === false) return { state: 'skipped' }
  const settings = ctx.config.project.regression.migration
  if (settings == null && !active?.enabled) return { state: 'skipped' }
  if (settings != null) {
    const problem = await migrationBaselineProblem(ctx, { baseline: settings.baseline, base, candidate })
    if (problem) return { state: 'fail', candidate, detail: problem }
  }
  if (!active?.enabled && !paths.some((path) => path.endsWith('.migration.json'))) return { state: 'skipped' }
  const scratch = ctx.paths.scratch({ purpose: 'integration-migration' })
  return ctx.git.withScratch({ commit: candidate, dir: scratch }, async (cwd) => {
    const setup = await runSetup(ctx, { cwd, signal })
    if (setup.state !== 'skipped' && setup.state !== 'pass') return { state: setup.aborted ? 'aborted' : 'fail', candidate, detail: 'setup for migration discovery failed: ' + setup.detail }
    return validateTestMigrations(ctx, { cwd, candidate, base, paths, signal })
  })
}

function assertMigrationConfig(ctx, proof) {
  if (proof.state !== 'pass' || proof.configSha256 === null) return
  const actual = createHash('sha256').update(readFileSync(ctx.paths.config())).digest('hex')
  if (actual !== proof.configSha256) throw new RatchetError('E_PRECONDITION_CONFIG', 'migration configuration changed before integration; retry after reconciling', {})
}

function migrationProtection(ctx, proof) {
  if (proof.state !== 'pass') return null
  const previous = loadState(ctx).testMigrationProtection
  return {
    enabled: true,
    baseline: proof.baseline,
    anchor: previous?.anchor ?? proof.anchor,
    discoverySha256: proof.discoverySha256,
    policySha256: proof.policySha256,
    transactions: [...(previous?.transactions ?? []), ...(proof.transactions ?? [])],
    retiredPaths: (previous?.retiredPaths ?? []).filter((path) => !proof.manifests.some((entry) => entry.path === path)),
    paths: [...new Set([...(previous?.paths ?? []), ...proof.manifests.map((manifest) => manifest.path)])].sort(),
  }
}

/** The fault-injection points of section 6.1 (tests only). */
export const FAULT_POINTS = Object.freeze(['after-lease', 'after-gate', 'before-integrate', 'after-ref-update', 'before-close'])

/**
 * Fault injection for tests (section 6.1). With `RATCHET_TEST=1` in the supervisor's environment,
 * `RATCHET_FAULT=<point>` makes the process kill itself with SIGKILL when it reaches that point, and
 * `RATCHET_FAULT=<point>:throw` makes it throw an internal error there. Without `RATCHET_TEST=1` the
 * variable is ignored.
 *
 * @param {{ env: Record<string, string | undefined> }} ctx
 * @param {string} point one of `FAULT_POINTS`
 * @returns {void}
 */
export function faultPoint(ctx, point) {
  if (ctx.env.RATCHET_TEST !== '1') return
  const fault = ctx.env.RATCHET_FAULT
  if (fault === `${point}:throw`) throw new Error(`fault injected at ${point}`)
  // FLOW.md F17.6: simulate a shutdown during dispatch.
  if (fault === `${point}:sigterm`) process.kill(process.pid, 'SIGTERM')
  if (fault === point) process.kill(process.pid, 'SIGKILL')
}

/**
 * @param {string} message
 * @param {{ ref: string, expected: string | null, actual: string | null }[]} violations
 * @returns {RatchetError} `E_INTEGRITY_VIOLATION` with `details.paths` (the refs) and `details.violations`
 */
function refViolation(message, violations) {
  return new RatchetError('E_INTEGRITY_VIOLATION', message, { paths: violations.map((violation) => violation.ref), violations })
}

/**
 * The ref check of section 7.5: `refs/heads/<integrationBranch>` must equal `state.integration`, and
 * every `ratchet/task/*` ref must equal its task's `accepted.commit`. While an advance is in flight
 * (`state.integrating`) the refs it is about may hold either their old or their new value.
 *
 * @param {object} ctx
 * @param {{ state?: object | null, tasks?: object[] | null }} [options] defaults: read from disk
 * @returns {Promise<{ ok: boolean, violations: { ref: string, expected: string | null, actual: string | null }[] }>}
 */
export async function checkRefs(ctx, { state = null, tasks = null } = {}) {
  const current = state ?? loadState(ctx)
  const byId = new Map((tasks ?? loadTasks(ctx)).map((task) => [task.id, task]))
  const { integrating } = current
  const violations = []

  const ref = integrationRef(ctx.config)
  const actual = await ctx.git.resolveRef(ref)
  const allowed = integrating === null ? [current.integration] : [current.integration, integrating.from, integrating.to]
  if (!allowed.includes(actual)) violations.push({ ref, expected: current.integration, actual })

  for (const entry of await ctx.git.listRefs(TASK_REF_PREFIX)) {
    const taskId = entry.ref.slice(TASK_REF_PREFIX.length)
    const expected = byId.get(taskId)?.accepted?.commit ?? null
    if (entry.sha === expected) continue
    if (integrating !== null && integrating.taskId === taskId && entry.sha === integrating.to) continue
    // Section 7.10: a revert in flight clears a reverted task's acceptance before it deletes its ref.
    if (integrating !== null && expected === null && Array.isArray(integrating.reverted) && integrating.reverted.includes(taskId)) continue
    violations.push({ ref: entry.ref, expected, actual: entry.sha })
  }
  return { ok: violations.length === 0, violations }
}

/**
 * Throw unless the ref check passes.
 * @param {object} ctx
 * @param {{ state?: object | null, tasks?: object[] | null }} [options]
 * @returns {Promise<void>}
 * @throws {RatchetError} `E_INTEGRITY_VIOLATION`; `details.paths` names the refs. The caller halts
 *   (section 7.5: "a difference is an integrity violation, never a new base")
 */
export async function assertRefs(ctx, options) {
  const { ok, violations } = await checkRefs(ctx, options)
  if (ok) return
  const lines = violations.map((violation) => `${violation.ref} is ${violation.actual ?? 'missing'}, expected ${violation.expected ?? 'no such ref'}`)
  throw refViolation(`a ratchet branch was changed outside ratchet: ${lines.join('; ')}`, violations)
}

/**
 * The integration tip as the state records it (the ref check has just shown the branch agrees).
 * @param {object} ctx
 * @param {object | null} state
 * @returns {string}
 * @throws {RatchetError} `E_PRECONDITION_NO_INTEGRATION` (exit 3) when the project has no integration tip yet
 */
function requireTip(ctx, state) {
  const tip = (state ?? loadState(ctx)).integration
  if (tip === null) {
    throw new RatchetError('E_PRECONDITION_NO_INTEGRATION', `the integration branch ${ctx.config.integrationBranch} has not been created; run "ratchet init"`, { branch: ctx.config.integrationBranch })
  }
  return tip
}

/**
 * Finish an acceptance whose ref update has happened (or is found to have happened): the task ref, the
 * task record (status `accepted`, `accepted`, the attempt with outcome `accepted`), `integrate.result`,
 * and then `state.integration` with the in-flight record cleared. Safe to repeat.
 *
 * @param {object} ctx
 * @param {object} integrating the `state.integrating` record
 * @param {object | null} state the caller's state document
 * @returns {Promise<{ task: object, tree: string }>}
 */
async function completeAcceptance(ctx, integrating, state) {
  const { taskId, attempt, from, to, receipt, replayed = false, record = null } = integrating
  const tree = await ctx.git.treeOf(to)
  if (tree === null) throw new RatchetError('E_GIT_NOT_FOUND', `the accepted commit ${to} does not exist`, { rev: to })

  const ref = taskRef(taskId)
  const existing = await ctx.git.resolveRef(ref)
  if (existing !== to) {
    const set = await ctx.git.updateRef(ref, to, existing, { message: `ratchet: ${taskId} accepted` })
    if (!set.ok) throw refViolation(`${ref} changed while the acceptance of ${taskId} was recorded`, [{ ref, expected: existing, actual: set.actual }])
  }

  let task = loadTask(ctx, taskId)
  // A crash between this task write and the state write below leaves the record complete; the human may
  // even have acknowledged it (`merged`) before the next tick reconciles. Either way it is not written again.
  const alreadyRecorded = (task.status === 'accepted' || task.status === 'merged') && task.accepted?.commit === to
  if (!alreadyRecorded) {
    const at = ctx.clock.iso()
    task = transitionTask(ctx, taskId, 'accepted', {
      reason: 'accepted',
      change: (stored) => {
        const previous = stored.attempts.find((entry) => entry.n === attempt)
        const draft = {
          ...(previous ?? newAttemptRecord({ n: attempt, tier: stored.tier, runner: ctx.config.roles.worker[stored.tier] ?? null, base: from, startedAt: stored.lease?.startedAt ?? at })),
          ...(record ?? {}),
        }
        const finished = {
          ...newAttemptRecord({ ...draft, n: attempt }),
          outcome: 'accepted',
          cause: null,
          commit: to,
          tree,
          feedback: null,
          endedAt: draft.endedAt ?? at,
          evidence: draft.evidence ?? ctx.paths.stateRel(ctx.paths.evidenceDir(taskId, attempt)),
        }
        stored.attempts = withAttempt(stored, finished).attempts
        stored.accepted = { commit: to, tree, base: from, at, receipt }
      },
    })
    writeJson(ctx.paths.evidence(taskId, attempt, 'outcome.json'), task.attempts.find((entry) => entry.n === attempt))
  }
  const journaled = alreadyRecorded
    && ctx.journal.read().some((event) => event.type === 'integrate.result' && event.taskId === taskId && event.attempt === attempt && event.to === to)
  // FLOW.md F3.1, a measure: the areas a replay is between (only with areas on).
  const between = replayed ? areasBetween(ctx, { taskId, attempt, areaOf: areaOfTaskId(ctx) }) : null
  if (!journaled) ctx.journal.append('integrate.result', { taskId, attempt, from, to, replayed, ...(between === null ? {} : { areas: between }) })

  changeState(ctx, state, (current) => {
    current.integration = to
    current.integrating = null
    if (integrating.migrationProtection) current.testMigrationProtection = integrating.migrationProtection
    current.lastAcceptTick = current.tick
    current.failedAttemptsSinceProgress = 0
    if (Array.isArray(current.failedTasksSinceProgress)) current.failedTasksSinceProgress = []
    current.acceptedSinceAudit += 1
    // Section 7.10: one more accepted task since the full suite last ran on the line.
    if (current.batch !== null && typeof current.batch === 'object' && Number.isInteger(current.batch.acceptedSince)) current.batch.acceptedSince += 1
  })
  return { task, tree }
}

/**
 * The compare-and-swap of the integration ref while `state.integrating` is recorded. When git fails
 * (rather than finding the ref moved), the ref is looked at again: still at `from`, nothing moved and the
 * in-flight record is cleared before the error is passed on, so it never outlives an advance that did
 * not happen. Otherwise the record stays for reconciliation (section 7.5).
 *
 * @param {object} ctx
 * @param {{ ref: string, to: string, from: string, message: string, state: object | null }} swap
 * @returns {Promise<{ ok: boolean, actual?: string | null }>} as `git.updateRef`
 * @throws {RatchetError} `E_GIT...` (the record cleared when the ref is still at `from`), `E_LOCK_LOST`
 */
async function swapIntegration(ctx, { ref, to, from, message, state }) {
  try {
    return await ctx.git.updateRef(ref, to, from, { message })
  } catch (error) {
    if (!isRatchetError(error, 'E_GIT')) throw error
    let actual
    try {
      actual = await ctx.git.resolveRef(ref)
    } catch (again) {
      if (!isRatchetError(again, 'E_GIT')) throw again
      ctx.log('warn', `after a failed update of ${ref} its value could not be read (${again.message}); reconciliation decides on the next tick`)
      throw error
    }
    if (actual === from) {
      changeState(ctx, state, (current) => {
        current.integrating = null
      })
    }
    throw error
  }
}

/**
 * Whether `state.json` records an advance in flight for this task and attempt (`state.integrating`). The
 * advance clears that record itself whenever the ref did not move, so a record that names the attempt
 * after an error means the integration branch may already point at its candidate: the attempt must not
 * be closed as anything but `accepted`, and only reconciliation (section 7.5) may finish it.
 *
 * @param {object} ctx
 * @param {{ taskId: string, attempt: number }} about
 * @returns {boolean} also true when `state.json` cannot be read: then nothing may be closed either
 */
export function integrationInFlight(ctx, { taskId, attempt }) {
  let integrating
  try {
    integrating = loadState(ctx).integrating
  } catch (error) {
    if (!isRatchetError(error)) throw error
    ctx.log('warn', `state.json could not be read to see whether an integration is in flight: ${error.message}`)
    return true
  }
  return integrating !== null && integrating.taskId === taskId && integrating.attempt === attempt
}

/**
 * Integrate a gated, verified candidate (section 7.5).
 *
 * | `result` | Meaning |
 * |---|---|
 * | `accepted` | integration now points at `commit`; the task is `accepted` with its attempt recorded |
 * | `held` | `integrationBranch` is checked out in a worktree: nothing moved, the candidate stays `gated` (`hold: "integration-checked-out"`) |
 * | `integration-conflict` | the change could not be replayed onto the new tip (`reason: "merge"`, `paths`), failed the gate there (`"gate"`) or did not improve the metric there (`"metric"`) |
 * | `infra` | the re-gate or the metric re-run was undetermined for a reason that is not the candidate's (`cause`) |
 * | `aborted` | the supervisor was interrupted during the re-gate |
 *
 * On `accepted` this function has written everything the acceptance needs, in one task write: status
 * `accepted`, `accepted { commit, tree, base, at, receipt }`, and the attempt record with outcome
 * `accepted` (the caller's `record` completed, or the attempt's existing record rewritten in place). It
 * has created `ratchet/task/<id>`, set `state.integration`, `lastAcceptTick`, reset
 * `failedAttemptsSinceProgress`, added 1 to `acceptedSinceAudit` and journaled `task.status` and
 * `integrate.result`. The caller journals `attempt.end` and removes the wip branch.
 *
 * @param {object} ctx
 * @param {object} options
 * @param {string} options.taskId a task that is `running` or `gated`
 * @param {number} options.attempt
 * @param {string} options.candidate `C'`: the commit the done gate passed
 * @param {string} options.base `B`: the integration tip the candidate was built on
 * @param {string} options.receipt state-relative path of the candidate's passing `gate.json`
 * @param {object | null} [options.reference] the step-3 states of this attempt, for a re-gate
 * @param {object | null} [options.record] the attempt record so far (`n`, `tier`, `runner`, `base`,
 *   `contractBase`, `startedAt`, `ended`, `killReason`, `claimedDone`, ...); stored with outcome `accepted`
 * @param {object | null} [options.state] the caller's state document, kept in step with the file
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<object>} `{ result, ... }`: for `accepted`: `commit`, `tree`, `from`, `to`,
 *   `replayed`, `receipt`, `task`, `flags`; for the others: `detail`, `feedback`, and `gate` / `metric`
 *   (the results of the re-gate and the metric re-run) when they ran
 * @throws {RatchetError} `E_INTEGRITY_VIOLATION` when a ratchet ref is not what the ledger says, or when
 *   a sealed file was changed (checked after the re-gate and the metric re-run, and once more right
 *   before the ref update; nothing is integrated);
 *   `E_INTEGRATE_RECEIPT` when there is no passing receipt for exactly the tree to integrate;
 *   `E_TRANSITION` when the task is neither `running` nor `gated`; `E_GIT...` from git. An error thrown
 *   after the ref update leaves `state.integrating` naming this attempt (`integrationInFlight`): the
 *   caller must not close the attempt, and reconciliation completes the acceptance
 */
export async function integrateCandidate(ctx, { taskId, attempt, candidate, base, receipt, reference = null, record = null, state = null, signal = null }) {
  faultPoint(ctx, 'before-integrate')
  const task = loadTask(ctx, taskId)
  if (task.status !== 'running' && task.status !== 'gated') {
    throw new RatchetError('E_TRANSITION', `task ${taskId} is ${task.status}; only a running or gated task can be integrated`, { taskId, from: task.status, to: 'accepted' })
  }
  const branch = ctx.config.integrationBranch
  const held = { result: 'held', hold: 'integration-checked-out', detail: `${branch} is checked out in a worktree; it is not advanced while that is so` }
  if (await ctx.git.isBranchCheckedOut(branch)) return held
  await reconcileIntegration(ctx, { state })
  await assertRefs(ctx, { state })
  const tip = requireTip(ctx, state)

  let to = candidate
  let receiptRel = receipt
  let gate = null
  let metric = null
  const replayed = tip !== base
  if (!replayed) {
    if (!(await ctx.git.isAncestor(tip, candidate))) {
      throw new RatchetError('E_INTEGRATE_BASE', `the candidate ${candidate} of task ${taskId} is not built on the integration tip ${tip}`, { taskId, candidate, tip })
    }
  } else {
    // RR-10: an append-only path both added to is merged as appends; the result is gated again like any replay.
    const merged = await mergeTreeAppending(ctx, { base, ours: tip, theirs: candidate, direction: 'apply' })
    if (merged.conflict) {
      const feedback = `integration-conflict: other work was accepted while this attempt ran, and your change does not apply on top of it. Conflicting paths: ${merged.paths.join(', ')}.`
      return { result: 'integration-conflict', reason: 'merge', paths: merged.paths, detail: feedback, feedback }
    }
    to = await ctx.git.commitTree({ tree: merged.tree, parents: [tip], message: `ratchet: ${taskId} attempt ${attempt}, replayed onto ${tip}` })
    gate = await regateReplayed(ctx, { task, attempt, candidate: to, base: tip, reference, state, signal })
    // Section 9.6: the manifest is verified after every gate, before its result is used.
    assertSealed(ctx, 'the re-gate of the replayed candidate ran')
    if (gate.result === 'aborted') return { result: 'aborted', detail: gate.detail, gate }
    if (gate.result === 'infra') return { result: 'infra', cause: gate.cause, detail: gate.detail, gate, flags: gate.flags }
    if (gate.result !== 'pass') {
      const feedback = `integration-conflict: your change passed on its own, but not on top of the work that was accepted while this attempt ran.\n${gate.feedback ?? ''}`.trimEnd()
      return { result: 'integration-conflict', reason: 'gate', paths: [], detail: gate.detail, feedback, gate, flags: gate.flags }
    }
    receiptRel = gate.receiptRel
    if (task.kind === 'improve') {
      const contractBase = await buildContractBase(ctx, { task, base: tip })
      metric = await runMetricGate(ctx, { task, attempt, base: contractBase.conflict ? tip : contractBase.commit, candidate: to, replay: true, signal })
      assertSealed(ctx, 'the metric gate of the replayed candidate ran')
      if (metric.result === 'aborted') return { result: 'aborted', detail: metric.detail, gate, metric }
      // Section 7.3: an undetermined run is attributed like a gate step (7.2 step 8). Only one that is not
      // the candidate's (`outcome: "infra"`) is infra here; one attributed to the candidate is
      // `not-improved`, which on a replay is an integration conflict (section 7.5).
      if (metric.outcome === 'infra') return { result: 'infra', cause: metric.cause ?? 'gate', detail: metric.detail, gate, metric }
      if (metric.result !== 'improved') {
        const feedback = `integration-conflict: on top of the work that was accepted while this attempt ran, your change no longer improves the metric. ${metric.feedback ?? ''}`.trimEnd()
        return { result: 'integration-conflict', reason: 'metric', paths: [], detail: metric.detail, feedback, gate, metric }
      }
    }
    // The re-gate took time: look again before anything moves.
    if (await ctx.git.isBranchCheckedOut(branch)) return held
    await assertRefs(ctx, { state })
  }

  const tree = await ctx.git.treeOf(to)
  if (!receiptCovers(readReceipt(ctx, receiptRel), tree)) {
    throw new RatchetError('E_INTEGRATE_RECEIPT', `there is no passing receipt for the tree of ${to} (task ${taskId}, ${receiptRel}); nothing is integrated without one`, { taskId, commit: to, tree, receipt: receiptRel })
  }

  // Discovery is an external input. Check it again immediately before advancing the ref.
  const migrationPaths = await migrationCandidatePaths(ctx, { base: tip, candidate: to, contractPaths: task.contract?.files ?? [] })
  const migration = await migrationOnCommit(ctx, { candidate: to, base: tip, paths: migrationPaths, signal })
  if (migration.state === 'aborted') return { result: 'aborted', detail: migration.detail }
  if (migration.state === 'fail') return { result: 'integration-conflict', reason: 'gate', paths: [], detail: migration.detail, feedback: migration.detail }
  const gateMigration = readReceipt(ctx, receiptRel)?.testMigration
  if ((gateMigration?.state === 'pass' || migration.state === 'pass')
      && (gateMigration?.state !== 'pass' || (gateMigration.requiredRegression && gateMigration.regression?.state !== 'pass')
        || migration.state !== 'pass' || gateMigration.candidate !== to
        || gateMigration.configSha256 !== migration.configSha256 || gateMigration.discoverySha256 !== migration.discoverySha256 || gateMigration.policySha256 !== migration.policySha256)) {
    const detail = 'test migration discovery changed after the candidate was gated'
    return { result: 'integration-conflict', reason: 'gate', paths: [], detail, feedback: detail }
  }

  // Section 9.6: nothing from an attempt in progress is integrated once a sealed file was changed, and
  // candidate code has run since the last check (the counterexamples, the re-gate, the metric).
  assertSealed(ctx, 'before the integration ref is advanced')
  const integrating = { taskId, attempt, from: tip, to, receipt: receiptRel, replayed, record, migrationProtection: migrationProtection(ctx, migration) }
  changeState(ctx, state, (current) => {
    assertMigrationConfig(ctx, migration)
    current.integrating = integrating
  })
  const ref = integrationRef(ctx.config)
  const swapped = await swapIntegration(ctx, { ref, to, from: tip, message: `ratchet: ${taskId} accepted`, state })
  if (!swapped.ok) {
    changeState(ctx, state, (current) => {
      current.integrating = null
    })
    throw refViolation(`${ref} was changed outside ratchet during integration: it is ${swapped.actual ?? 'missing'}, expected ${tip}`, [{ ref, expected: tip, actual: swapped.actual }])
  }
  faultPoint(ctx, 'after-ref-update')
  const done = await completeAcceptance(ctx, integrating, state)
  return { result: 'accepted', commit: to, tree: done.tree, from: tip, to, replayed, receipt: receiptRel, task: done.task, gate, metric, flags: gate?.flags ?? [] }
}

/**
 * Repair an interrupted advance (tick step 4, section 7.5). With `state.integrating` set:
 *
 * - the integration ref equals `to`: complete the acceptance (task ref, status `accepted`, the attempt
 *   recorded as `accepted`, `state.integration`, `lastAcceptTick`, `integrate.result`);
 * - the ref equals `from`: clear the record; the task is then recovered like any crashed attempt;
 * - anything else is an integrity violation.
 *
 * @param {object} ctx
 * @param {{ state?: object | null }} [options]
 * @returns {Promise<{ action: 'none' | 'completed' | 'cleared', taskId: string | null, attempt: number | null, task?: object }>}
 *   after `completed` the caller must not record that attempt as `crashed`
 * @throws {RatchetError} `E_INTEGRITY_VIOLATION`
 */
export async function reconcileIntegration(ctx, { state = null } = {}) {
  const current = state ?? loadState(ctx)
  const { integrating } = current
  if (integrating === null) return { action: 'none', taskId: null, attempt: null }
  const { taskId = null, attempt = null, from, to } = integrating
  const ref = integrationRef(ctx.config)
  const actual = await ctx.git.resolveRef(ref)
  if (actual === to) {
    if (taskId === null && Number.isInteger(integrating.batch)) {
      await finishRevert(ctx, integrating, state, { reconciled: true })
      return { action: 'completed', taskId: null, attempt: null }
    }
    if (taskId === null) {
      finishSync(ctx, state, { from, to, main: integrating.main ?? null, migrationProtection: integrating.migrationProtection ?? null })
      return { action: 'completed', taskId: null, attempt: null }
    }
    const { task } = await completeAcceptance(ctx, integrating, state)
    return { action: 'completed', taskId, attempt, task }
  }
  if (actual === from) {
    changeState(ctx, state, (stored) => {
      stored.integrating = null
    })
    return { action: 'cleared', taskId, attempt }
  }
  throw refViolation(`${ref} is ${actual ?? 'missing'}; an interrupted integration left it at neither ${from} nor ${to}`, [{ ref, expected: to, actual }])
}

/**
 * Finish the advance to a batched run's revert commit (section 7.10) once the integration ref points at
 * it: every reverted task goes from `accepted` back to `ready` (reason `regression-batch`, `accepted`
 * cleared, its accepted attempt keeps its outcome and gains the run's feedback and `reverted`), its task
 * ref is deleted, `batch.result` is journaled, and `state.integration` and `state.batch` are written with
 * the in-flight record cleared. Safe to repeat: a task already returned and a result already journaled
 * are not done again.
 *
 * @param {object} ctx
 * @param {object} integrating the `state.integrating` record: `{ from, to, batch, reverted, feedback, report }`;
 *   `feedback` maps a reverted task id to the text its next brief gets
 * @param {object | null} state the caller's state document
 * @param {{ reconciled?: boolean }} [options] journal the result with `reconciled: true`
 * @returns {Promise<{ reverted: string[] }>}
 */
async function finishRevert(ctx, integrating, state, { reconciled = false } = {}) {
  const { to, batch: n, reverted = [], feedback = null, report = {} } = integrating
  const at = ctx.clock.iso()
  for (const taskId of reverted) {
    const task = loadTask(ctx, taskId)
    if (task.status === 'accepted') {
      transitionTask(ctx, taskId, 'ready', {
        reason: 'regression-batch',
        by: 'regression-batch',
        change: (stored) => {
          const last = stored.attempts.at(-1)
          if (last !== undefined) {
            const text = isObject(feedback) && typeof feedback[taskId] === 'string' ? feedback[taskId] : last.feedback
            stored.attempts = withAttempt(stored, { ...last, feedback: text, reverted: { batch: n, revert: to, at } }).attempts
          }
          stored.accepted = null
        },
      })
    }
    const ref = taskRef(taskId)
    const existing = await ctx.git.resolveRef(ref)
    if (existing !== null) await ctx.git.deleteRef(ref, existing)
  }
  const journaled = ctx.journal.read().some((event) => event.type === 'batch.result' && event.n === n && event.revert === to)
  if (!journaled) {
    ctx.journal.append('batch.result', { ...report, n, result: 'fail', reverted, revert: to, ...(reconciled ? { reconciled: true } : {}) })
  }
  changeState(ctx, state, (current) => {
    const before = current.batch !== null && typeof current.batch === 'object' ? current.batch : { runs: 0 }
    current.integration = to
    current.integrating = null
    if (integrating.migrationProtection) current.testMigrationProtection = integrating.migrationProtection
    current.batch = { ...before, green: to, at, acceptedSince: 0, failing: null, runs: Math.max(before.runs ?? 0, n) }
  })
  return { reverted }
}

/**
 * Advance the integration branch to the revert commit of a batched full-suite run (section 7.10), as an
 * integration advances (section 7.5): reconcile, ref check, manifest check, the durable in-flight record,
 * compare-and-swap; then `finishRevert`. The caller runs it inside the integration lock
 * (`pipeline.serialized(ctx, 'integrate', ...)`), after the suite passed on `to` and its receipt was
 * written.
 *
 * | `result` | Meaning |
 * |---|---|
 * | `advanced` | integration points at `to`; the tasks in `reverted` are `ready` again |
 * | `held` | `integrationBranch` is checked out in a worktree: nothing moved |
 * | `moved` | the integration tip is no longer `from`: nothing moved |
 *
 * @param {object} ctx
 * @param {object} options
 * @param {string} options.from the integration tip the revert commit was built on
 * @param {string} options.to the revert commit
 * @param {string} options.receipt state-relative path of its passing receipt
 * @param {number} options.batch the run's number
 * @param {string[]} options.reverted the tasks it takes back out
 * @param {Record<string, string>} options.feedback by reverted task id, the text its next brief gets
 * @param {object} options.report the other fields of `batch.result`
 * @param {object | null} [options.state] the caller's state document
 * @returns {Promise<{ result: 'advanced' | 'held' | 'moved', detail?: string }>}
 * @throws {RatchetError} `E_INTEGRITY_VIOLATION` when a ratchet ref or a sealed file was changed outside
 *   ratchet; `E_INTEGRATE_RECEIPT` without a passing receipt for `to`'s tree; `E_GIT...` from git (an
 *   error after the ref update leaves `state.integrating` for reconciliation)
 */
export async function advanceRevert(ctx, { from, to, receipt, batch, reverted, feedback, report, state = null }) {
  const branch = ctx.config.integrationBranch
  if (await ctx.git.isBranchCheckedOut(branch)) return { result: 'held', detail: `${branch} is checked out in a worktree; it is not advanced while that is so` }
  await reconcileIntegration(ctx, { state })
  await assertRefs(ctx, { state })
  const tip = requireTip(ctx, state)
  if (tip !== from) return { result: 'moved', detail: `the integration tip moved from ${from} to ${tip}` }
  const tree = await ctx.git.treeOf(to)
  if (!receiptCovers(readReceipt(ctx, receipt), tree)) {
    throw new RatchetError('E_INTEGRATE_RECEIPT', `there is no passing receipt for the tree of the revert commit ${to} (${receipt}); nothing is integrated without one`, { commit: to, tree, receipt })
  }
  const changed = await ctx.git.diffTree(from, to)
  const paths = changed.map((entry) => entry.path)
  const migration = await migrationOnCommit(ctx, { candidate: to, base: from, paths, signal: null })
  if (migration.state === 'fail' || migration.state === 'aborted') return { result: 'held', detail: migration.detail }
  // Section 9.6: the suite ran candidate code since the last check.
  assertSealed(ctx, 'before the integration ref is advanced to a revert')
  const integrating = { taskId: null, attempt: null, from, to, receipt, replayed: false, batch, reverted, feedback, report, migrationProtection: migrationProtection(ctx, migration) }
  changeState(ctx, state, (current) => {
    assertMigrationConfig(ctx, migration)
    current.integrating = integrating
  })
  const ref = integrationRef(ctx.config)
  const swapped = await swapIntegration(ctx, { ref, to, from, message: `ratchet: batched suite run ${batch} reverts ${reverted.length > 0 ? reverted.join(', ') : 'work no task made'}`, state })
  if (!swapped.ok) {
    changeState(ctx, state, (current) => {
      current.integrating = null
    })
    throw refViolation(`${ref} was changed outside ratchet during a revert: it is ${swapped.actual ?? 'missing'}, expected ${from}`, [{ ref, expected: from, actual: swapped.actual }])
  }
  await finishRevert(ctx, integrating, state)
  return { result: 'advanced' }
}

/**
 * The tree ids of commits, in one git call when every commit exists.
 * @param {object} ctx
 * @param {string[]} commits
 * @returns {Promise<Map<string, string | null>>} null for a commit that does not exist
 */
async function treesOf(ctx, commits) {
  const trees = new Map()
  if (commits.length === 0) return trees
  if (commits.every((commit) => /^[0-9a-f]{40,64}$/.test(commit))) {
    const bulk = await ctx.git.run(['rev-parse', ...commits.map((commit) => `${commit}^{tree}`)])
    const lines = bulk.state === 'pass' ? bulk.stdout.split('\n').filter(Boolean) : []
    if (lines.length === commits.length) {
      commits.forEach((commit, index) => trees.set(commit, lines[index]))
      return trees
    }
  }
  for (const commit of commits) trees.set(commit, await ctx.git.treeOf(commit))
  return trees
}

/**
 * The invariant of section 7.5, which must hold after every tick: for every task with status `accepted`
 * or `merged`, `accepted.commit` is an ancestor of the integration tip, and the receipt named in
 * `accepted.receipt` has `result: "pass"` and `tree` equal to the tree of `accepted.commit`.
 *
 * @param {object} ctx
 * @param {{ tasks?: object[] | null }} [options] default: read from disk
 * @returns {Promise<{ ok: boolean, violations: { taskId: string, problem: string }[] }>}
 */
export async function checkInvariant(ctx, { tasks = null } = {}) {
  const violations = []
  const accepted = (tasks ?? loadTasks(ctx)).filter((task) => task.status === 'accepted' || task.status === 'merged')
  const tip = await ctx.git.resolveRef(integrationRef(ctx.config))
  const recorded = accepted.filter((task) => {
    if (task.accepted !== null) return true
    violations.push({ taskId: task.id, problem: `status ${task.status} without an accepted record` })
    return false
  })
  if (tip === null) {
    for (const task of recorded) violations.push({ taskId: task.id, problem: 'the integration branch does not exist' })
    return { ok: violations.length === 0, violations }
  }
  const trees = await treesOf(ctx, [...new Set(recorded.map((task) => task.accepted.commit))])
  const present = [...trees].filter(([, tree]) => tree != null).map(([commit]) => commit)
  const included = await reachableAcceptances(ctx, present, tip)
  for (const task of recorded) {
    const { commit, receipt: rel } = task.accepted
    const tree = trees.get(commit)
    if (tree === null || tree === undefined) {
      violations.push({ taskId: task.id, problem: `the accepted commit ${commit} does not exist` })
      continue
    }
    if (!included.has(commit)) violations.push({ taskId: task.id, problem: `the accepted commit ${commit} is not an ancestor of the integration tip ${tip}` })
    let receipt = null
    try {
      receipt = readReceipt(ctx, rel)
    } catch (error) {
      if (!isRatchetError(error)) throw error
    }
    if (receipt === null) violations.push({ taskId: task.id, problem: `the receipt ${rel} is missing or unreadable` })
    else if (receipt.result !== 'pass') violations.push({ taskId: task.id, problem: `the receipt ${rel} has result ${JSON.stringify(receipt.result)}, not "pass"` })
    else if (receipt.tree !== tree) violations.push({ taskId: task.id, problem: `the receipt ${rel} is for tree ${receipt.tree}, but ${commit} has tree ${tree}` })
  }
  return { ok: violations.length === 0, violations }
}

/**
 * Record a finished sync in the state and the journal.
 * @param {object} ctx
 * @param {object | null} state
 * @param {{ from: string, to: string, main: string | null }} sync
 * @returns {void}
 */
/** Commits one `integration.accepted` event names at most. */
const MAX_ACCEPTED_COMMITS = 1000

/**
 * FLOW.md F15.2: record the commits a person (`trust`) or a sync accepted onto the integration branch as
 * points of their own kind, so a batched run's bisect can land on exactly one of them and never blames a task
 * for it: `integration.accepted { from, to, commits, by }`, the first-parent commits after `from` up to `to`,
 * oldest first (just `to` when `from` is not on that chain).
 * @param {object} ctx
 * @param {{ from: string | null, to: string, by: string }} move
 * @returns {Promise<string[]>} the commits recorded
 */
export async function acceptIntegration(ctx, { from, to, by }) {
  let commits = [to]
  if (typeof from === 'string' && from !== to && await ctx.git.isAncestor(from, to)) {
    commits = (await ctx.git.ok(['rev-list', '--first-parent', to, `^${from}`], { heavy: true })).split('\n').filter(Boolean).reverse()
  }
  const recorded = commits.slice(-MAX_ACCEPTED_COMMITS)
  ctx.journal.append('integration.accepted', { from, to, commits: recorded, by, ...(recorded.length < commits.length ? { truncated: commits.length } : {}) })
  return recorded
}

function finishSync(ctx, state, { from, to, main, by = null, migrationProtection = null }) {
  changeState(ctx, state, (current) => {
    current.integration = to
    if (migrationProtection) current.testMigrationProtection = migrationProtection
    current.integrating = null
  })
  ctx.journal.append('sync.result', { result: 'advanced', from, to, main, ...(by === null ? {} : { by }) })
}

/**
 * `ratchet sync` (section 7.5): bring `mainBranch` into integration when the human has committed there.
 * The merge is made without a checkout; setup and regression run on the result in a scratch repository;
 * integration advances only if they pass.
 *
 * | `result` | Meaning |
 * |---|---|
 * | `up-to-date` | integration already contains `mainBranch`; nothing to do |
 * | `advanced` | integration now points at `to` (the tip of `mainBranch` itself when integration had nothing of its own, otherwise a merge commit with parents integration and main) |
 * | `conflict` | the merge has content conflicts (`paths`, `messages`); integration is unchanged |
 * | `failed` | setup or regression did not pass on the merge (`step`, `state`, `detail`, `tail`); integration is unchanged |
 * | `held` | `integrationBranch` is checked out in a worktree; integration is unchanged |
 * | `aborted` | the supervisor was interrupted while the merge was being checked; integration is unchanged |
 *
 * `conflict` and `failed` are what the `sync` escalation is opened for (by the caller, which exits 4).
 * Every result except `held` is journaled as `sync.result`.
 *
 * @param {object} ctx
 * @param {{ state?: object | null, signal?: AbortSignal | null }} [options]
 * @returns {Promise<object>} `{ result, from, to, main, ... }`
 * @throws {RatchetError} `E_PRECONDITION_NO_MAIN` (exit 3) when `mainBranch` does not exist;
 *   `E_INTEGRITY_VIOLATION` when a ratchet ref is not what the ledger says
 */
export async function syncMain(ctx, { state = null, signal = null, source = null, by = 'sync' } = {}) {
  const { mainBranch, integrationBranch, project } = ctx.config
  await reconcileIntegration(ctx, { state })
  if (await ctx.git.isBranchCheckedOut(integrationBranch)) {
    return { result: 'held', hold: 'integration-checked-out', detail: `${integrationBranch} is checked out in a worktree; it is not advanced while that is so` }
  }
  // FLOW.md F17.3: `integration adopt` of the very commit the branch was moved to by hand puts the branch back
  // to its sealed tip first; the commit then goes through the same gate as any other.
  if (source !== null) {
    const ref = integrationRef(ctx.config)
    const actual = await ctx.git.resolveRef(ref)
    const sealed = requireTip(ctx, state)
    if (actual === source && actual !== sealed) await ctx.git.updateRef(ref, sealed, actual, { message: `ratchet: ${integrationBranch} put back to its sealed tip before adopting ${source}` })
  }
  await assertRefs(ctx, { state })
  const from = requireTip(ctx, state)
  const main = source ?? await ctx.git.resolveRef(`refs/heads/${mainBranch}`)
  if (main === null) throw new RatchetError('E_PRECONDITION_NO_MAIN', `the main branch ${mainBranch} does not exist`, { branch: mainBranch })
  const report = (result, extra = {}) => {
    ctx.journal.append('sync.result', { result, from, to: extra.to ?? from, main, ...(source === null ? {} : { by }) })
    return { result, from, to: from, main, ...extra }
  }
  if (await ctx.git.isAncestor(main, from)) return report('up-to-date')

  let to = main
  const fastForward = await ctx.git.isAncestor(from, main)
  if (!fastForward) {
    const merged = await ctx.git.mergeTree({ ours: from, theirs: main })
    const what = source === null ? mainBranch : source
    if (merged.conflict) {
      return report('conflict', { paths: merged.paths, messages: merged.messages, detail: `merging ${what} into ${integrationBranch} conflicts in: ${merged.paths.join(', ')}` })
    }
    to = await ctx.git.commitTree({ tree: merged.tree, parents: [from, main], message: source === null ? `ratchet: sync ${mainBranch} into ${integrationBranch}` : `ratchet: adopt ${source} into ${integrationBranch}` })
  }

  const changes = await ctx.git.diffTree(from, to)
  const migrationPaths = changes.filter((entry) => entry.status !== 'D').map((entry) => entry.path)
  const migration = await migrationOnCommit(ctx, { candidate: to, base: from, paths: migrationPaths, signal })
  if (migration.state === 'aborted') return report('aborted', { detail: migration.detail })
  if (migration.state === 'fail') return report('failed', { step: 'test-migration', state: 'fail', detail: migration.detail })

  // Setup and regression on the result. Measuring it as a baseline runs both and caches the answer for
  // the tip integration is about to have.
  const measured = await measureBaseline(ctx, { commit: to, state, signal, allowProposed: migration.state === 'pass' })
  if (measured.aborted === true) return report('aborted', { detail: 'the sync was interrupted while setup and regression ran on the merge' })
  if (migration.state === 'pass' && (!measured.configured || measured.entry?.state !== 'pass'
      || measured.entry?.run !== 'pass' || measured.entry?.exitCode !== 0
      || Object.values(measured.entry?.failed ?? {}).some((count) => count > 0))) {
    return report('failed', { step: 'test-migration', state: 'fail', detail: 'test migration full regression did not pass cleanly' })
  }
  if (measured.configured) {
    if (measured.entry.state !== 'pass') {
      const step = measured.entry.run === 'skipped' ? 'setup' : 'regression'
      return report('failed', { step, state: step === 'setup' ? measured.entry.setup : measured.entry.state, detail: measured.entry.detail || `project.${step} did not pass on the merge`, tail: measured.tail })
    }
  } else if (project.setup.cmd.trim() !== '') {
    const scratch = ctx.paths.scratch({ purpose: 'sync' })
    const setup = await ctx.git.withScratch({ commit: to, dir: scratch }, (cwd) => runSetup(ctx, { cwd, signal }))
    if (setup.aborted === true) return report('aborted', { detail: 'the sync was interrupted while setup ran on the merge' })
    if (setup.state !== 'pass') return report('failed', { step: 'setup', state: setup.state, detail: `project.setup did not pass on the merge: ${setup.detail}`, tail: setup.tail })
  }

  if (await ctx.git.isBranchCheckedOut(integrationBranch)) {
    return { result: 'held', hold: 'integration-checked-out', detail: `${integrationBranch} is checked out in a worktree; it is not advanced while that is so` }
  }
  const recheckedMigration = await migrationOnCommit(ctx, { candidate: to, base: from, paths: migrationPaths, signal })
  if (recheckedMigration.state === 'aborted') return report('aborted', { detail: recheckedMigration.detail })
  if (recheckedMigration.state === 'fail') return report('failed', { step: 'test-migration', state: 'fail', detail: recheckedMigration.detail })
  if (migration.state === 'pass' && (recheckedMigration.configSha256 !== migration.configSha256 || recheckedMigration.discoverySha256 !== migration.discoverySha256 || recheckedMigration.policySha256 !== migration.policySha256)) {
    return report('failed', { step: 'test-migration', state: 'fail', detail: 'test migration discovery changed during regression' })
  }
  if (recheckedMigration.state === 'pass') ctx.journal.append('test-migration.validated', recheckedMigration)

  // Setup and regression ran the merge's code: the manifest is verified before integration moves (section 9.6).
  assertSealed(ctx, 'before the integration ref is advanced by sync')
  changeState(ctx, state, (current) => {
    assertMigrationConfig(ctx, recheckedMigration)
    current.integrating = { taskId: null, attempt: null, from, to, receipt: null, replayed: false, sync: true, main, migrationProtection: migrationProtection(ctx, recheckedMigration) }
  })
  const ref = integrationRef(ctx.config)
  const swapped = await swapIntegration(ctx, { ref, to, from, message: `ratchet: sync ${mainBranch}`, state })
  if (!swapped.ok) {
    changeState(ctx, state, (current) => {
      current.integrating = null
    })
    throw refViolation(`${ref} was changed outside ratchet during sync: it is ${swapped.actual ?? 'missing'}, expected ${from}`, [{ ref, expected: from, actual: swapped.actual }])
  }
  finishSync(ctx, state, { from, to, main, by: source === null ? null : by, migrationProtection: migrationProtection(ctx, recheckedMigration) })
  // FLOW.md F15.2: a fast-forward puts the main branch's own commits on the first-parent chain; a merge is a
  // sync point already.
  if (fastForward) await acceptIntegration(ctx, { from, to, by })
  return { result: 'advanced', from, to, main, fastForward }
}
