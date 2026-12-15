/**
 * The requirement audit (FLOW.md F4): the supervisor's run of the requirement table, sealed under
 * `audits/requirements/<n>.json`.
 *
 * - **Due** (F4.5) when `requirementAudit.everyAccepted` tasks were accepted since the last run, or
 *   `requirementAudit.everyTicks` cycles did work since it (`state.requirementAudit.activeTicks`); both 0,
 *   the default, means only `ratchet audit requirements` makes a run.
 * - **The table** comes from the ledger alone (`requirement-table.mjs`): the requirements of
 *   `mission.requirements` and of the approved discovery plan, every task, the gate receipt of each
 *   accepted try, `state.missionEvidence`, and the proofs' results on the tip.
 * - **Re-runs on the tip**: at most `requirementAudit.rerun` task checks per run, each in a fresh scratch
 *   repository of the tip after `project.setup`, within `audit.timeoutSec` together: those that failed on
 *   a tip before first, then those never run on a tip, then the oldest. A result is kept for the tip it ran
 *   on and carried into later runs while the tip has not moved. The commands run with the supervisor's
 *   rights, so the integrity manifest is verified after them, before the run is sealed (section 9.6).
 * - **The auditor's part** (F4.6) is `requirement-auditor.mjs`; this module gives it the table and seals
 *   what it kept.
 *
 * Nothing here accepts, rejects or holds work.
 */
import { isObject } from './records.mjs'
import { join } from 'node:path'
import { loadDiscovery } from './discovery.mjs'
import { suitePending } from './batch.mjs'
import { assertSealed } from './escalations.mjs'
import { faultPoint } from './integrate.mjs'
import { ensureDir, listDir, readJsonIfExists, removeRecursive } from './fsx.mjs'
import { runSetup } from './gate.mjs'
import { integrationRef, loadTasks } from './ledger.mjs'
import { loadLinks } from './links.mjs'
import { changeState, runStep } from './regression.mjs'
import { REQUIREMENT_STATUSES, changesSince, requirementTable, requirementsOf } from './requirement-table.mjs'
import { loadState } from './state.mjs'

/** Version of a run record. */
export const RUN_VERSION = 1

/** Task statuses whose work counts as accepted. */
const ACCEPTED = Object.freeze(['accepted', 'merged', 'satisfied'])
/** How much of a re-run's output a run record keeps. */
const TAIL_CHARS = 1500
const RUN_FILE = /^([1-9]\d{0,8})\.json$/
/** How many runs are kept; older ones, with their outputs, are removed when a run is sealed. */
export const KEEP_RUNS = 30

/** @param {object} ctx @returns {string} `audits/requirements` in the state directory */
export function runsDir(ctx) {
  return join(ctx.paths.auditsDir(), 'requirements')
}

/**
 * The numbers of the sealed runs, oldest first.
 * @param {object} ctx
 * @returns {number[]}
 */
export function runNumbers(ctx) {
  return listDir(runsDir(ctx)).flatMap((name) => {
    const match = RUN_FILE.exec(name)
    return match === null ? [] : [Number(match[1])]
  }).sort((a, b) => a - b)
}

/**
 * A sealed run, or null when there is no such run.
 * @param {object} ctx
 * @param {number | 'last'} which
 * @returns {object | null}
 */
export function readRun(ctx, which = 'last') {
  const numbers = runNumbers(ctx)
  const n = which === 'last' ? numbers.at(-1) : which
  if (n === undefined || !numbers.includes(n)) return null
  const run = readJsonIfExists(join(runsDir(ctx), `${n}.json`), null)
  return isObject(run) ? run : null
}

/**
 * Whether a run is due in this cycle (F4.5).
 * @param {object} ctx
 * @param {{ state: object, tasks: readonly object[] }} options
 * @returns {boolean}
 */
export function requirementAuditDue(ctx, { state, tasks }) {
  const { everyAccepted, everyTicks } = ctx.config.requirementAudit
  if (everyAccepted > 0) {
    // A run that failed counts as a run for the schedule: it is tried again after the next step, not every cycle.
    const since = Math.max(readRun(ctx)?.acceptedTotal ?? 0, state.requirementAudit?.failedAcceptedTotal ?? 0)
    const accepted = tasks.filter((task) => ACCEPTED.includes(task.status)).length
    if (accepted - since >= everyAccepted) return true
  }
  return everyTicks > 0 && (state.requirementAudit?.activeTicks ?? 0) >= everyTicks
}

/**
 * Count one cycle toward `everyTicks` when it started a try (the caller's state document and the file, in
 * step). A cycle that only audited, planned or reviewed is not counted, so an audit never makes itself due.
 * @param {object} ctx
 * @param {object} state
 * @param {number} tries the tries the cycle started
 */
export function countActiveTick(ctx, state, tries) {
  if (ctx.config.requirementAudit.everyTicks === 0 || !(tries > 0)) return
  changeState(ctx, state, (stored) => {
    stored.requirementAudit = { ...(isObject(stored.requirementAudit) ? stored.requirementAudit : {}), activeTicks: (stored.requirementAudit?.activeTicks ?? 0) + 1 }
  })
}

/**
 * The gate receipt of each accepted task's accepted try, by task id; null where it cannot be read.
 * @param {object} ctx
 * @param {readonly object[]} tasks
 * @returns {Map<string, object | null>}
 */
function receiptsOf(ctx, tasks) {
  const receipts = new Map()
  for (const task of tasks) {
    if (!ACCEPTED.includes(task.status) || typeof task.accepted?.receipt !== 'string') continue
    let receipt = null
    try {
      receipt = readJsonIfExists(join(ctx.stateDir, task.accepted.receipt), null)
    } catch {
      receipt = null
    }
    receipts.set(task.id, isObject(receipt) ? receipt : null)
  }
  return receipts
}

/**
 * The newest result of each task-check proof on any tip, as the last run recorded them (`proofResults`).
 * @param {object | null} previous the last run
 * @returns {Map<string, { state: string, commit: string, at: string, tail?: string }>}
 */
function knownResults(previous) {
  const recorded = isObject(previous?.proofResults) ? previous.proofResults : {}
  return new Map(Object.entries(recorded).filter(([, result]) => isObject(result) && typeof result.commit === 'string' && typeof result.state === 'string'))
}

/**
 * The task checks of a table that a run could re-run on the tip, each once, in the order F4.5 gives.
 * @param {ReturnType<typeof requirementTable>} table
 * @param {ReadonlyMap<string, { state: string, commit: string, at: string }>} known
 * @param {string} tip
 * @param {ReadonlyMap<string, object>} tasks by id
 * @returns {{ key: string, cmd: string, timeoutSec: number }[]}
 */
export function rerunOrder(table, known, tip, tasks) {
  const candidates = new Map()
  for (const row of table.requirements) {
    for (const statement of row.statements) {
      for (const proof of statement.proofs) {
        // A held-out check is never re-run here: it needs its hidden files (FLOW.md F4.3).
        if (proof.kind === 'mission-check' || proof.heldOut === true || proof.cmd === '' || candidates.has(proof.test)) continue
        const result = known.get(proof.test)
        if (result?.commit === tip) continue
        const task = tasks.get(proof.task)
        const extra = proof.kind === 'extra-check' ? (task?.extraChecks ?? []).find((check) => check.id === proof.check) : null
        const timeoutSec = (extra ?? task?.check)?.timeoutSec ?? 300
        const rank = result === undefined ? 1 : result.state === 'fail' ? 0 : 2
        candidates.set(proof.test, { key: proof.test, cmd: proof.cmd, timeoutSec, rank, at: result?.at ?? '' })
      }
    }
  }
  return [...candidates.values()]
    .sort((a, b) => a.rank - b.rank || a.at.localeCompare(b.at) || a.key.localeCompare(b.key))
    .map(({ key, cmd, timeoutSec }) => ({ key, cmd, timeoutSec }))
}

/**
 * Re-run task checks on the tip (F4.5 `rerun`), each in its own fresh scratch repository after
 * `project.setup`, the outputs stored in `dir`.
 * @param {object} ctx
 * @param {{ order: ReturnType<typeof rerunOrder>, max: number, tip: string, dir: string, signal: AbortSignal | null }} options
 * @returns {Promise<{ results: Map<string, object>, aborted: boolean }>}
 */
async function rerunOnTip(ctx, { order, max, tip, dir, signal }) {
  const results = new Map()
  const deadline = Date.now() + ctx.config.audit.timeoutSec * 1000
  for (const [index, proof] of order.slice(0, max).entries()) {
    if (deadline - Date.now() < 1000 || signal?.aborted) break
    const outputFile = join(ensureDir(dir), `rerun-${index + 1}.out`)
    let aborted = false
    await ctx.git.withScratch({ commit: tip, dir: ctx.paths.scratch({ purpose: 'requirement-audit' }) }, async (cwd) => {
      const at = ctx.clock.iso()
      const setup = await runSetup(ctx, { cwd, signal })
      if (setup.aborted === true) {
        aborted = true
        return
      }
      if (setup.state !== 'skipped' && setup.state !== 'pass') {
        results.set(proof.key, { state: 'undetermined', commit: tip, at, tail: `project.setup did not pass: ${setup.detail}`.slice(-TAIL_CHARS) })
        return
      }
      // What is left of audit.timeoutSec after the setup, so the setups do not add to the bound.
      const left = Math.floor((deadline - Date.now()) / 1000)
      if (left < 1) return
      const ran = await runStep(ctx, { cmd: proof.cmd, timeoutSec: Math.min(proof.timeoutSec, left), cwd, outputFile, signal })
      if (ran.aborted === true) {
        aborted = true
        return
      }
      results.set(proof.key, { state: ran.state, commit: tip, at, tail: String(ran.tail ?? '').slice(-TAIL_CHARS) })
    })
    if (aborted) return { results, aborted: true }
  }
  return { results, aborted: false }
}

/**
 * The F5 assurance and F8 flaky lookups, when those packages are present (capabilities `assurance` and
 * `flaky.ledger`; FLOW.md F5.4 and F8): null otherwise. Imported lazily so that this module works without them.
 * @param {object} ctx
 * @returns {Promise<{ assurance: ((task: object) => string | null) | null, flaky: ((proof: object) => boolean) | null }>}
 */
export async function packageLookups(ctx, { state = null, tasks = null } = {}) {
  let assurance = null
  let flaky = null
  try {
    // FLOW.md F5.4: `assuranceOf(task, { elementAccepted, suitePending })` → `{ level, basis, gaps }`;
    // `elementAcceptance(ctx)` gives the per-task predicate for `elementAccepted`, and the batched suite's
    // `suitePending` (FL-11) the tasks whose full suite has not passed yet (at most `checked`).
    const module = await import('./assurance.mjs')
    if (typeof module.assuranceOf === 'function') {
      const accepted = typeof module.elementAcceptance === 'function' ? module.elementAcceptance(ctx) : null
      const all = tasks ?? loadTasks(ctx)
      const pending = await suitePending(ctx, { state, tasks: all })
      const findings = module.findingsByParent?.(all)
      assurance = (task) => module.assuranceOf(task, {
        elementAccepted: typeof accepted === 'function' && accepted(task) === true,
        suitePending: pending.has(task.id),
        followUps: findings ? findings.get(task.id) ?? [] : module.followUpsOf?.(all, task.id) ?? null,
      })?.level ?? null
    }
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
  }
  try {
    const module = await import('./flaky.mjs')
    // F8 records flakiness only when `flaky.mode` is on; with it off the ledger is empty, not "recorded".
    if (typeof module.openFlaky === 'function' && module.flakyOn?.(ctx.config) === true) {
      const open = module.openFlaky(ctx)
      flaky = (proof) => open.has(proof.test)
    }
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
  }
  return { assurance, flaky }
}

/**
 * Record that a scheduled run failed (FLOW.md F4.5), so that it is due again only at the next step of the
 * schedule: `failedAcceptedTotal` for `everyAccepted`, and the cycle count starts over.
 * @param {object} ctx
 * @param {{ state: object, tasks: readonly object[] }} options
 */
export function noteFailedRun(ctx, { state, tasks }) {
  const accepted = tasks.filter((task) => ACCEPTED.includes(task.status)).length
  changeState(ctx, state, (stored) => {
    stored.requirementAudit = { ...(isObject(stored.requirementAudit) ? stored.requirementAudit : {}), activeTicks: 0, failedAcceptedTotal: accepted }
  })
}

/**
 * Remove the runs older than the newest `KEEP_RUNS`, each record through the integrity manifest (a sealed
 * removal) and the outputs beside it.
 * @param {object} ctx
 */
function pruneRuns(ctx) {
  const numbers = runNumbers(ctx)
  for (const n of numbers.slice(0, Math.max(0, numbers.length - KEEP_RUNS))) {
    ctx.integrity.remove(join(runsDir(ctx), `${n}.json`))
    removeRecursive(join(runsDir(ctx), String(n)))
  }
}

/**
 * Make a run (FLOW.md F4): build the table, re-run proofs on the tip, let the auditor complete it when
 * asked, seal the record and journal it.
 *
 * @param {object} ctx
 * @param {object} [options]
 * @param {'schedule' | 'command' | 'goal-claim'} [options.trigger]
 * @param {object | null} [options.state] the caller's state document, kept in step
 * @param {object[] | null} [options.tasks] every task (default: read from disk)
 * @param {((input: object) => Promise<object>) | null} [options.auditor] the auditor's part
 *   (`requirement-auditor.mjs` `completeTable`), or null to skip it
 * @param {Awaited<ReturnType<typeof packageLookups>> | null} [options.lookups] F5 and F8 (default: detected)
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<{ ran: boolean, aborted: boolean, detail: string, run: object | null }>}
 * @throws {RatchetError} `E_INTEGRITY_VIOLATION` when the state directory changed while proofs ran
 */
export async function runRequirementAudit(ctx, { trigger = 'command', state = null, tasks = null, auditor = null, lookups = null, signal = null } = {}) {
  faultPoint(ctx, 'requirement-audit')
  const current = state ?? loadState(ctx)
  const tip = current.integration ?? await ctx.git.resolveRef(integrationRef(ctx.config))
  const all = tasks ?? loadTasks(ctx)
  const discovery = loadDiscovery(ctx)
  const plan = discovery?.approved ?? null
  const requirements = requirementsOf({ mission: ctx.config.mission?.requirements, plan })
  const { assurance, flaky } = lookups ?? await packageLookups(ctx, { state: current, tasks: all })
  const previous = readRun(ctx)
  const known = knownResults(previous)
  const receipts = receiptsOf(ctx, all)
  // FLOW.md F14.3: links are read whenever they are on record; they only say where to look.
  const links = loadLinks(ctx)
  const build = (tipResults) => requirementTable({
    requirements, tasks: all, elements: plan?.elements ?? [], receipts, missionEvidence: current.missionEvidence ?? null, tip, tipResults, flaky, assurance, links,
  })

  const n = (runNumbers(ctx).at(-1) ?? 0) + 1
  let table = build(known)
  let rerun = 0
  const max = ctx.config.requirementAudit.rerun
  if (tip !== null && max > 0) {
    const order = rerunOrder(table, known, tip, new Map(all.map((task) => [task.id, task])))
    const ran = await rerunOnTip(ctx, { order, max, tip, dir: join(runsDir(ctx), String(n)), signal })
    // The re-run commands ran with the supervisor's rights: anything they did to the state directory is
    // found before the run is sealed (section 9.6).
    assertSealed(ctx, 'the requirement audit re-ran checks on the tip')
    if (ran.aborted) return { ran: false, aborted: true, detail: 'the supervisor was interrupted while proofs were re-run', run: null }
    for (const [key, result] of ran.results) known.set(key, result)
    rerun = ran.results.size
    if (rerun > 0) table = build(known)
  }

  let audited = { auditor: null, refused: [] }
  if (auditor !== null) {
    audited = await auditor({ table, tip, n, state: current, tasks: all, plan, signal })
    if (audited.aborted) return { ran: false, aborted: true, detail: 'the supervisor was interrupted while the auditor ran', run: null }
  }

  // Kept for the next run: the newest result of every task check the table still names, on whatever tip.
  const named = new Set(table.requirements.flatMap((row) => row.statements.flatMap((statement) => statement.proofs.map((proof) => proof.test))))
  const proofResults = Object.fromEntries([...known].filter(([key]) => named.has(key)).sort(([a], [b]) => a.localeCompare(b)))
  const run = {
    version: RUN_VERSION,
    n,
    at: ctx.clock.iso(),
    trigger,
    tip,
    sources: { mission: Object.keys(ctx.config.mission?.requirements ?? {}).length > 0, discovery: plan?.revision ?? null },
    counts: table.counts,
    requirements: table.requirements,
    unlinked: table.unlinked,
    flakiness: flaky === null ? 'not-recorded' : 'recorded',
    assurance: assurance === null ? 'not-recorded' : 'recorded',
    auditor: audited.auditor,
    changes: changesSince(previous, table.requirements),
    acceptedTotal: all.filter((task) => ACCEPTED.includes(task.status)).length,
    proofResults,
  }
  ensureDir(runsDir(ctx))
  ctx.integrity.writeJson(join(runsDir(ctx), `${n}.json`), run)
  pruneRuns(ctx)
  changeState(ctx, current, (stored) => {
    stored.requirementAudit = { activeTicks: 0 }
  })
  for (const refusal of audited.refused) ctx.journal.append('audit.requirements.refused', { n, ...refusal })
  ctx.journal.append('audit.requirements', {
    n, trigger, tip, counts: run.counts, unlinked: run.unlinked.count, rerun,
    kept: audited.auditor?.kept ?? 0, refused: audited.refused.length, proposed: audited.auditor?.proposed ?? [],
  })
  return { ran: true, aborted: false, detail: '', run }
}

/**
 * The plain lines of a run, for `ratchet audit requirements`.
 * @param {object} run
 * @returns {string[]}
 */
export function runLines(run) {
  const words = { works: 'works', partly: 'partly', open: 'open', wrong: 'wrong', noTask: 'no task yet' }
  const lines = [`requirement audit ${run.n} on ${String(run.tip ?? 'no tip').slice(0, 12)}: ${countWords(run.counts)}`]
  for (const row of run.requirements) {
    const proven = row.statements.filter((statement) => statement.status === 'proven').length
    const notProven = row.statements.filter((statement) => statement.status !== 'proven').map((statement) => `${statement.label ?? `#${statement.index + 1}`} ${statement.status}`)
    const of = row.statements.length === 0 ? '' : `: ${proven} of ${row.statements.length} statements proven`
    lines.push(`${row.id} ${words[row.status]}${of}${notProven.length > 0 ? `; ${notProven.slice(0, 6).join(', ')}${notProven.length > 6 ? ` and ${notProven.length - 6} more` : ''}` : ''}${row.missing ? ` — ${row.missing}` : ''}${row.proposed ? ` (proposed ${row.proposed})` : ''}`)
  }
  lines.push(`work that serves no stated requirement: ${run.unlinked.count} task${run.unlinked.count === 1 ? '' : 's'}`)
  if (run.flakiness === 'not-recorded') lines.push('flakiness: not recorded')
  if (run.changes.since !== null) {
    lines.push(run.changes.status.length === 0 ? `since audit ${run.changes.since}: no status changed` : `since audit ${run.changes.since}: ${run.changes.status.map((change) => `${change.id} ${change.from === null ? 'new' : words[change.from]} → ${words[change.to]}`).join(', ')}`)
  }
  return lines
}

/**
 * "12 works, 5 partly, 2 open, 0 wrong, 1 no task yet".
 * @param {Record<string, number>} counts
 * @returns {string}
 */
export function countWords(counts) {
  const words = { works: 'works', partly: 'partly', open: 'open', wrong: 'wrong', noTask: 'no task yet' }
  return REQUIREMENT_STATUSES.map((status) => `${counts[status] ?? 0} ${words[status]}`).join(', ')
}

/**
 * The digest's line for the last run (F4.8), or null when there is none.
 * @param {object | null} run
 * @param {string} age e.g. "2 h ago"
 * @returns {string | null}
 */
export function digestLine(run, age) {
  if (run === null) return null
  const words = { works: 'works', partly: 'partly', open: 'open', wrong: 'wrong', noTask: 'no task yet' }
  const changed = run.changes.since === null ? '' : run.changes.status.length === 0 ? `; since audit ${run.changes.since}: no change` : `; since audit ${run.changes.since}: ${run.changes.status.slice(0, 4).map((change) => `${change.id} ${change.from === null ? 'new' : words[change.from]} → ${words[change.to]}`).join(', ')}${run.changes.status.length > 4 ? ` and ${run.changes.status.length - 4} more` : ''}`
  return `Requirements (audit ${run.n}, ${age}): ${countWords(run.counts)}${changed}.`
}
