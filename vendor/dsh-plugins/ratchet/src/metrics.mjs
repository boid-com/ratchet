/**
 * The metrics of DESIGN.md section 10: is this progress or motion?
 *
 * Everything is computed from the ledger (`tasks/*.json`), the journal and `state.json`, plus git for
 * the two line counts, and never from anything an agent wrote. Each metric is given twice: over all time
 * and over the last 24 hours. A ratio whose denominator is 0 is `null`.
 *
 *   {
 *     at, window: { hours: 24, since },
 *     allTime: { ...window metrics }, last24h: { ...window metrics },
 *     ticksSinceAccept, humanQueue: { awaitingReview, openEscalations }, frontier: { day, calls, usd }
 *   }
 *
 * Window metrics:
 *
 * | Metric | Source |
 * |---|---|
 * | `attempts` | attempt records whose end (else start) lies in the window |
 * | `accepted` | tasks whose `accepted.at` lies in the window |
 * | `falseDoneRate` | attempts with `claimedDone` and an outcome other than `accepted`, `verify-held`, `integration-conflict` / attempts with `claimedDone` |
 * | `acceptRate` | attempts with outcome `accepted` / attempts in which a worker ran (`ended` is not null) |
 * | `wastedRunRate` | attempts with outcome `no-change`, or killed with a done gate that did not pass / attempts in which a worker ran |
 * | `tamperEvents` | `gate.tamper` journal events (all time: at least the number of tasks flagged `tamper`) |
 * | `scopeViolations`, `tooLarge` | attempts with those outcomes |
 * | `kills` | attempts by `killReason`; `trespass` also counts the `trespass` journal events of runs that have no attempt record (verifier, planner, auditor, the infra probe), since a trespass by any role is a signal for the human |
 * | `verifier` | `verify.result` journal events: verdicts by decision, counterexample classifications, objections |
 * | `unsupportedFindings` | sum of `audit.result.unsupportedFindings` |
 * | `churnRatio` | 1 - net / gross (git numstat; see `lineMetrics`) |
 * | `netLinesPerAccepted` | (added - deleted lines on integration over the window) / accepted tasks |
 * | `secondsPerAccepted` | worker run time (`attempt.end.ms`) / accepted tasks |
 * | `stoppedForHuman`, `stoppedOther` | `stopped.stoppedTime`: time no new work could start, waiting for a person / for a hold that clears itself |
 * | `localBusy` | `localBusyTime`: time a non-frontier worker was generating (run time minus tool waits) |
 * | `reviewMinutes` | `reviewTime`: the reviews that ran (`verify.result` with `ran`), median and total run time in minutes |
 *
 * Not per window: `suite` (only with `project.regression.schedule: "batched"`, section 7.10), when the
 * full suite last passed on the accepted work and since when it fails, from `state.batch` and the newest
 * `batch.result`.
 *
 * The journal is rotated, so journal-based counts cover the retained journal; the ledger-based ones cover
 * everything.
 */
import { isObject } from './records.mjs'
import { budgetDay, budgetOn } from './budget.mjs'
import { openEscalations } from './escalations.mjs'
import { KILL_REASONS, loadTasks } from './ledger.mjs'
import { loadState } from './state.mjs'
import { attentionSummary } from './steps.mjs'
import { showDuration, stoppedTime } from './stopped.mjs'
import { teethSummary } from './teeth.mjs'

/** The length of the recent window. */
export const WINDOW_HOURS = 24

/** Outcomes after which a `claimedDone` attempt is not a false claim (section 10). */
const DONE_HONOURED = Object.freeze(['accepted', 'verify-held', 'integration-conflict'])

/** Outcomes that are only reached when the done gate passed, used when the journal no longer has the gate result. */
const AFTER_PASSING_GATE = Object.freeze(['accepted', 'verify-held', 'verify-fail', 'integration-conflict', 'not-improved'])

/** The decisions a verification can end with (section 7.4). */
const VERIFY_DECISIONS = Object.freeze(['verified', 'verify-fail', 'objection', 'undetermined'])

const HOUR_MS = 3_600_000
const RATIO_DIGITS = 4
const HEADER_LINE = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64})$/
const NUMSTAT_LINE = /^(\d+|-)\t(\d+|-)\t/

/**
 * A ratio, or null when the denominator is 0 (section 10).
 * @param {number} numerator
 * @param {number} denominator
 * @returns {number | null} rounded to four decimals
 */
export function ratio(numerator, denominator) {
  if (denominator === 0) return null
  const scale = 10 ** RATIO_DIGITS
  return Math.round((numerator / denominator) * scale) / scale
}

/**
 * Whether a timestamp lies in a window.
 * @param {unknown} iso an ISO timestamp
 * @param {number | null} since epoch milliseconds, or null for all time
 * @returns {boolean} false for a missing or unreadable timestamp when the window has a start
 */
function inWindow(iso, since) {
  if (since === null) return true
  const at = typeof iso === 'string' ? Date.parse(iso) : Number.NaN
  return Number.isFinite(at) && at >= since
}

/**
 * @param {string} taskId
 * @param {number} attempt
 * @returns {string} the key of one attempt in the journal indexes
 */
function attemptKey(taskId, attempt) {
  return `${taskId}\0${attempt}`
}

/**
 * What the journal says about attempts: whether the done gate of an attempt passed, and how long its
 * worker ran.
 * @param {readonly object[]} events journal events, oldest first
 * @returns {{ gatePassed: Map<string, boolean>, runMs: Map<string, number> }}
 */
function indexJournal(events) {
  const gatePassed = new Map()
  const runMs = new Map()
  for (const event of events) {
    if (!isObject(event) || typeof event.taskId !== 'string' || !Number.isInteger(event.attempt)) continue
    const key = attemptKey(event.taskId, event.attempt)
    // The re-gate of a replayed candidate is a second gate of the same attempt; the done gate is the first.
    if (event.type === 'gate.result' && event.replay !== true) gatePassed.set(key, event.result === 'pass')
    if (event.type === 'attempt.end' && event.resumed !== true && typeof event.ms === 'number' && Number.isFinite(event.ms)) {
      runMs.set(key, Math.max(runMs.get(key) ?? 0, event.ms))
    }
  }
  return { gatePassed, runMs }
}

/**
 * How long the worker of an attempt ran: the journal's `attempt.end.ms`, else (the event was rotated
 * away) the attempt's whole duration from the ledger, which includes its gates.
 * @param {object} attempt the attempt record
 * @param {number | undefined} journaled milliseconds from the journal
 * @returns {number} milliseconds
 */
function workerMs(attempt, journaled) {
  if (journaled !== undefined) return journaled
  const from = Date.parse(attempt.startedAt ?? '')
  const to = Date.parse(attempt.endedAt ?? '')
  return Number.isFinite(from) && Number.isFinite(to) && to > from ? to - from : 0
}

/**
 * The window metrics that need no git: counts and ratios from the ledger and the journal.
 *
 * @param {object} facts
 * @param {readonly object[]} facts.tasks every task record
 * @param {readonly object[]} facts.events journal events, oldest first
 * @param {number | null} [facts.since] start of the window in epoch milliseconds; null: all time
 * @returns {{ attempts: number, accepted: number, steered: number, falseDoneRate: number | null, acceptRate: number | null,
 *   wastedRunRate: number | null, tamperEvents: number, scopeViolations: number, tooLarge: number,
 *   kills: Record<string, number>, verifier: { verdicts: Record<string, number>, unavailable: number,
 *   counterexamples: { reproduced: number, invalid: number, notReproduced: number, undetermined: number }, objections: number },
 *   unsupportedFindings: number, secondsPerAccepted: number | null }}
 */
export function windowCounts({ tasks, events, since = null }) {
  const { gatePassed, runMs } = indexJournal(events)
  const kills = Object.fromEntries(KILL_REASONS.map((reason) => [reason, 0]))
  let attempts = 0
  let workerRan = 0
  let claimedDone = 0
  let falseDone = 0
  let acceptedAttempts = 0
  let wasted = 0
  let scopeViolations = 0
  let tooLarge = 0
  let workerRunMs = 0
  let accepted = 0
  let steered = 0

  for (const task of tasks) {
    if (isObject(task.accepted) && inWindow(task.accepted.at, since)) accepted += 1
    for (const attempt of task.attempts ?? []) {
      if (!inWindow(attempt.endedAt ?? attempt.startedAt, since)) continue
      attempts += 1
      const key = attemptKey(task.id, attempt.n)
      const ran = attempt.ended !== null && attempt.ended !== undefined
      if (ran) {
        workerRan += 1
        workerRunMs += workerMs(attempt, runMs.get(key))
      }
      if (attempt.claimedDone === true) {
        claimedDone += 1
        if (!DONE_HONOURED.includes(attempt.outcome)) falseDone += 1
      }
      if (attempt.outcome === 'accepted') acceptedAttempts += 1
      // Section 11.5: an attempt whose worker was given the operator's guidance while it ran.
      if (attempt.steered === true) steered += 1
      if (attempt.outcome === 'scope-violation') scopeViolations += 1
      if (attempt.outcome === 'too-large') tooLarge += 1
      if (typeof attempt.killReason === 'string') kills[attempt.killReason] = (kills[attempt.killReason] ?? 0) + 1
      const passed = gatePassed.get(key) ?? AFTER_PASSING_GATE.includes(attempt.outcome)
      if (ran && (attempt.outcome === 'no-change' || (attempt.ended === 'killed' && !passed))) wasted += 1
    }
  }

  const verdicts = Object.fromEntries(VERIFY_DECISIONS.map((decision) => [decision, 0]))
  const counterexamples = { reproduced: 0, invalid: 0, notReproduced: 0, undetermined: 0 }
  let unavailable = 0
  let unsampled = 0
  let tamperEvents = 0
  const planning = { admitted: 0, waiting: 0, empty: 0, rejected: 0, undetermined: 0 }
  let unsupportedFindings = 0
  const count = (value) => (Number.isInteger(value) && value > 0 ? value : 0)
  for (const event of events) {
    if (!isObject(event) || !inWindow(event.ts, since)) continue
    if (event.type === 'plan.result' && event.n != null) {
      if (event.result === 'none-admitted') planning[event.tasks === 0 ? 'empty' : 'rejected'] += 1
      else if (['admitted', 'waiting', 'undetermined'].includes(event.result)) planning[event.result] += 1
    }
    if (event.type === 'gate.tamper') tamperEvents += 1
    if (event.type === 'audit.result') unsupportedFindings += count(event.unsupportedFindings)
    // A worker attempt's trespass is on its attempt record, counted above. The other roles, and the infra
    // hold's start-up probe of the worker runner (attempt 0), have no attempt record.
    if (event.type === 'trespass' && (event.role !== 'worker' || event.attempt === 0)) kills.trespass += 1
    if (event.type !== 'verify.result') continue
    // Section 7.4: a routine change not drawn for review was not meant to be reviewed.
    if (event.decision === 'unsampled') {
      unsampled += 1
      continue
    }
    // A verification that could not run (no budget, no fresh canary) returned no verdict.
    if (event.ran === false) {
      unavailable += 1
      continue
    }
    if (typeof event.decision === 'string') verdicts[event.decision] = (verdicts[event.decision] ?? 0) + 1
    counterexamples.reproduced += count(event.reproduced)
    counterexamples.invalid += count(event.invalid)
    counterexamples.notReproduced += count(event.notReproduced)
    counterexamples.undetermined += count(event.undetermined)
  }
  // The journal is rotated; the flag on the task is not. All time is never less than the flagged tasks.
  if (since === null) tamperEvents = Math.max(tamperEvents, tasks.filter((task) => (task.flags ?? []).includes('tamper')).length)

  return {
    attempts,
    accepted,
    steered,
    planning,
    falseDoneRate: ratio(falseDone, claimedDone),
    acceptRate: ratio(acceptedAttempts, workerRan),
    wastedRunRate: ratio(wasted, workerRan),
    tamperEvents,
    scopeViolations,
    tooLarge,
    kills,
    verifier: { verdicts, unavailable, unsampled, counterexamples, objections: verdicts.objection },
    unsupportedFindings,
    secondsPerAccepted: accepted === 0 ? null : Math.round(workerRunMs / accepted) / 1000,
  }
}

/**
 * Resolve the trees of several commits with one git process.
 * @param {object} ctx
 * @param {readonly string[]} commits full commit ids
 * @returns {Promise<Map<string, string> | null>} commit to tree id (a missing commit is left out); null
 *   when git could not answer
 */
async function treesOf(ctx, commits) {
  const wanted = [...new Set(commits)]
  if (wanted.length === 0) return new Map()
  const result = await ctx.git.run(['cat-file', '--batch-check'], { stdin: `${wanted.map((commit) => `${commit}^{tree}`).join('\n')}\n` })
  if (result.state !== 'pass') return null
  const lines = result.stdout.split('\n').filter((line) => line !== '')
  if (lines.length !== wanted.length) return null
  const trees = new Map()
  lines.forEach((line, index) => {
    const [id, type] = line.split(' ')
    if (type === 'tree') trees.set(wanted[index], id)
  })
  return trees
}

/**
 * Added and deleted lines between pairs of trees (`git diff-tree --numstat`, no rename detection), with
 * one git process for all pairs. Binary files count as no lines.
 * @param {object} ctx
 * @param {readonly [string, string][]} pairs tree ids
 * @returns {Promise<Map<string, { added: number, deleted: number }> | null>} keyed by `"<a> <b>"`; null
 *   when git could not answer
 */
async function treeLineCounts(ctx, pairs) {
  const counts = new Map(pairs.map(([a, b]) => [`${a} ${b}`, { added: 0, deleted: 0 }]))
  // Identical trees differ in nothing; git prints no header for them either.
  const lines = [...new Set(pairs.filter(([a, b]) => a !== b).map(([a, b]) => `${a} ${b}`))]
  if (lines.length === 0) return counts
  const result = await ctx.git.run(
    ['diff-tree', '-r', '--numstat', '--no-renames', '--no-ext-diff', '--no-textconv', '--stdin'],
    { stdin: `${lines.join('\n')}\n`, heavy: true },
  )
  if (result.state !== 'pass') return null
  let current = null
  for (const line of result.stdout.split('\n')) {
    if (HEADER_LINE.test(line)) {
      current = counts.get(line) ?? null
      continue
    }
    const record = NUMSTAT_LINE.exec(line)
    if (record === null || current === null) continue
    if (record[1] !== '-') current.added += Number(record[1])
    if (record[2] !== '-') current.deleted += Number(record[2])
  }
  return counts
}

/**
 * The two line metrics of section 10 for one window.
 *
 * - net: the added and deleted lines of `git diff --numstat` between the integration tip at the start of
 *   the window (the `accepted.base` of the first task accepted in it) and at its end (`tip`);
 * - gross: the sum over the tasks accepted in the window of the added plus deleted lines of
 *   `git diff --numstat <accepted.base> <accepted.commit>`;
 * - `churnRatio` = 1 - (net added + net deleted) / gross, near 1 when work is being undone;
 * - `netLinesPerAccepted` = (net added - net deleted) / accepted tasks.
 *
 * Both are null when no task was accepted in the window, when the gross is 0 (`churnRatio`), or when a
 * commit can no longer be read.
 *
 * @param {object} ctx
 * @param {object} facts
 * @param {readonly object[]} facts.tasks every task record
 * @param {number | null} [facts.since] start of the window in epoch milliseconds; null: all time
 * @param {string | null} facts.tip the integration tip at the end of the window
 * @returns {Promise<{ churnRatio: number | null, netLinesPerAccepted: number | null }>}
 */
export async function lineMetrics(ctx, { tasks, since = null, tip }) {
  const none = { churnRatio: null, netLinesPerAccepted: null }
  const accepted = tasks
    .filter((task) => isObject(task.accepted) && typeof task.accepted.base === 'string' && typeof task.accepted.commit === 'string' && inWindow(task.accepted.at, since))
    .sort((a, b) => String(a.accepted.at ?? '').localeCompare(String(b.accepted.at ?? '')))
  if (accepted.length === 0 || typeof tip !== 'string' || tip === '') return none
  const start = accepted[0].accepted.base
  const trees = await treesOf(ctx, [start, tip, ...accepted.flatMap((task) => [task.accepted.base, task.accepted.commit])])
  if (trees === null || !trees.has(start) || !trees.has(tip)) return none
  const pairs = [[trees.get(start), trees.get(tip)]]
  for (const task of accepted) {
    if (!trees.has(task.accepted.base) || !trees.has(task.accepted.commit)) return none
    pairs.push([trees.get(task.accepted.base), trees.get(task.accepted.commit)])
  }
  const counts = await treeLineCounts(ctx, pairs)
  if (counts === null) return none
  const net = counts.get(pairs[0].join(' '))
  const gross = pairs.slice(1).reduce((sum, pair) => {
    const lines = counts.get(pair.join(' '))
    return sum + lines.added + lines.deleted
  }, 0)
  const churn = ratio(net.added + net.deleted, gross)
  return {
    churnRatio: churn === null ? null : Math.round((1 - churn) * 10 ** RATIO_DIGITS) / 10 ** RATIO_DIGITS,
    netLinesPerAccepted: ratio(net.added - net.deleted, accepted.length),
  }
}

/**
 * Summarize pending reviews from the ledger and throughput from retained journal events.
 * Missing or future timestamps are excluded from age and throughput measurements.
 */
export function reviewQueueHealth(tasks, events, now) {
  const pending = tasks.filter((task) => task.status === 'accepted')
  const validTime = (value) => {
    const time = typeof value === 'string' ? Date.parse(value) : Number.NaN
    return Number.isFinite(time) && time <= now ? time : null
  }
  const pendingTimes = pending.map((task) => validTime(task.accepted?.at))
  const dated = pendingTimes.filter((time) => time !== null)
  const oldest = dated.reduce((earliest, time) => earliest === null || time < earliest ? time : earliest, null)
  const acknowledgments = events.filter((event) => event.type === 'human.action' && event.action === 'review.ack' && Array.isArray(event.taskIds))
    .map((event) => ({ at: validTime(event.ts), count: new Set(event.taskIds.filter((id) => typeof id === 'string')).size }))
    .filter((entry) => entry.at !== null && entry.count > 0)
  const lastReviewed = acknowledgments.reduce((latest, entry) => latest === null || entry.at > latest ? entry.at : latest, null)
  return {
    oldestAcceptedAt: oldest === null ? null : new Date(oldest).toISOString(),
    oldestAgeSeconds: oldest === null ? null : Math.floor((now - oldest) / 1000),
    undatedAccepted: pendingTimes.length - dated.length,
    reviewedLast24Hours: acknowledgments.filter((entry) => entry.at >= now - WINDOW_HOURS * HOUR_MS).reduce((count, entry) => count + entry.count, 0),
    lastReviewedAt: lastReviewed === null ? null : new Date(lastReviewed).toISOString(),
  }
}

/**
 * Compute the metrics of section 10 (`ratchet metrics`, `CHECKPOINT.md`, the auditor's prompt).
 * Read-only: nothing is written and no configured command runs.
 *
 * @param {object} ctx
 * @param {object} [facts] what the caller already has in memory; everything else is read from disk
 * @param {object | null} [facts.state] the state document
 * @param {readonly object[] | null} [facts.tasks] every task record
 * @param {readonly object[] | null} [facts.events] journal events, oldest first
 * @param {readonly object[] | null} [facts.escalations] the open escalations
 * @returns {Promise<{ at: string, window: { hours: number, since: string }, allTime: object, last24h: object,
 *   ticksSinceAccept: number, humanQueue: { awaitingReview: number, openEscalations: number },
 *   frontier: { day: string, calls: number, usd: number } }>} the window objects are `windowCounts` plus
 *   `churnRatio` and `netLinesPerAccepted`
 */
export async function computeMetrics(ctx, { state = null, tasks = null, events = null, escalations = null } = {}) {
  const current = state ?? loadState(ctx)
  const ledger = tasks ?? loadTasks(ctx)
  const journal = events ?? ctx.journal.read()
  const open = escalations ?? openEscalations(ctx)
  const now = ctx.clock.now()
  const since = now.getTime() - WINDOW_HOURS * HOUR_MS
  const tip = current.integration

  const window = async (start) => {
    const counts = windowCounts({ tasks: ledger, events: journal, since: start })
    const lines = await lineMetrics(ctx, { tasks: ledger, since: start, tip })
    const { secondsPerAccepted, ...rest } = counts
    const stopped = stoppedTime(journal, { since: start, now: now.getTime() })
    const localBusy = localBusyTime(journal, { since: start, now: now.getTime(), isFrontier: (runner) => ctx.config.runners?.[runner]?.frontier === true })
    const reviewMinutes = reviewTime(journal, { since: start })
    return { ...rest, churnRatio: lines.churnRatio, netLinesPerAccepted: lines.netLinesPerAccepted, secondsPerAccepted, ...stopped, localBusy, reviewMinutes }
  }
  const today = budgetOn(current.budget, budgetDay(ctx))
  return {
    at: now.toISOString(),
    window: { hours: WINDOW_HOURS, since: new Date(since).toISOString() },
    allTime: await window(null),
    last24h: await window(since),
    ticksSinceAccept: current.tick - current.lastAcceptTick,
    supervision: { managerReviews: journal.filter((e) => e.type === 'manager.result').length, managerActions: journal.filter((e) => e.type === 'manager.action' && e.applied).length, humanActions: journal.filter((e) => e.type === 'human.action').length, localBusyMeaning: 'worker elapsed time minus tool waits; estimate, not measured GPU utilization' },
    humanQueue: { awaitingReview: ledger.filter((task) => task.status === 'accepted').length, openEscalations: open.length },
    reviewQueue: reviewQueueHealth(ledger, journal, now.getTime()),
    frontier: { day: today.day, calls: today.frontierCalls, usd: today.frontierUsd },
    ...(ctx.config.project?.regression?.schedule === 'batched' ? { suite: suiteStatus(current, journal) } : {}),
    ...(journal.some((event) => event?.type === 'suite.measured') ? { suiteTime: suiteTime(journal) } : {}),
    // QUALITY.md Q13: whether the checks of accepted tasks would have noticed a bug.
    ...(teethSummary(current) === null ? {} : { teeth: teethSummary(current) }),
    // QUALITY.md Q12: what workers spent their calls on.
    ...attentionMetric(ledger),
  }
}

/**
 * `attention` (QUALITY.md Q12): the attention measures of every attempt that carries them, as one
 * summary.
 * @param {readonly object[]} tasks every task of the ledger
 * @returns {{ attention?: ReturnType<typeof attentionSummary> }} no key when no attempt carries the measures
 */
function attentionMetric(tasks) {
  const runs = tasks.flatMap((task) => task.attempts.map((attempt) => attempt.attention).filter((attention) => attention !== null && typeof attention === 'object'))
  return runs.length === 0 ? {} : { attention: attentionSummary(runs) }
}

/**
 * `suiteTime` (QUALITY.md Q4): how long the full suite takes, from the `suite.measured` events: the
 * newest run that decided something, the first one, the median of the newest five, and the growth
 * between the first and the newest.
 * @param {readonly object[]} events journal events, oldest first
 * @returns {{ runs: number, lastMs: number | null, lastAt: string | null, lastPassCount: number | null, firstMs: number | null, medianMs: number | null, growth: number | null }}
 */
export function suiteTime(events) {
  const runs = events.filter((event) => event?.type === 'suite.measured' && Number.isFinite(event.ms) && event.state !== 'undetermined')
  if (runs.length === 0) return { runs: 0, lastMs: null, lastAt: null, lastPassCount: null, firstMs: null, medianMs: null, growth: null }
  const last = runs.at(-1)
  const first = runs[0]
  const recent = runs.slice(-5).map((event) => event.ms).sort((a, b) => a - b)
  const medianMs = recent.length % 2 === 1 ? recent[(recent.length - 1) / 2] : Math.round((recent[recent.length / 2 - 1] + recent[recent.length / 2]) / 2)
  return {
    runs: runs.length,
    lastMs: last.ms,
    lastAt: last.ts ?? null,
    lastPassCount: Number.isFinite(last.passCount) ? last.passCount : null,
    firstMs: first.ms,
    medianMs,
    growth: first.ms > 0 ? Math.round((last.ms / first.ms) * 100) / 100 : null,
  }
}

/**
 * `reviewMinutes` (section 10, section 7.4): the reviews within a window that ran (`verify.result` with
 * `ran` true and a run time `ms`), and the median and total of their run time, in minutes, two decimals.
 * @param {readonly object[]} events journal events, oldest first
 * @param {{ since?: number | null }} [options] start of the window in epoch milliseconds; null: all time
 * @returns {{ reviews: number, median: number | null, total: number }}
 */
export function reviewTime(events, { since = null } = {}) {
  const runs = []
  for (const event of events) {
    if (event?.type !== 'verify.result' || event.ran !== true || !Number.isFinite(event.ms) || event.ms < 0 || !inWindow(event.ts, since)) continue
    runs.push(event.ms)
  }
  const minutes = (ms) => Math.round((ms / 60000) * 100) / 100
  if (runs.length === 0) return { reviews: 0, median: null, total: 0 }
  runs.sort((a, b) => a - b)
  const middle = Math.floor(runs.length / 2)
  const median = runs.length % 2 === 1 ? runs[middle] : (runs[middle - 1] + runs[middle]) / 2
  return { reviews: runs.length, median: minutes(median), total: minutes(runs.reduce((sum, ms) => sum + ms, 0)) }
}

/**
 * `suite` (section 10, section 7.10): when the full suite last passed on the accepted work, since when
 * it fails, and the newest batched run.
 * @param {object} state the state document
 * @param {readonly object[]} events journal events, oldest first
 * @returns {{ lastPassAt: string | null, lastPassCommit: string | null, failingSince: string | null, lastRun: { n: number, at: string, result: string, summary: string } | null }}
 */
export function suiteStatus(state, events) {
  const batch = isObject(state.batch) ? state.batch : {}
  const last = events.findLast((event) => event?.type === 'batch.result') ?? null
  const failingSince = isObject(batch.failing)
    ? events.find((event) => event?.type === 'batch.result' && event.result !== 'pass' && event.tip === batch.failing.tip)?.ts ?? batch.failing.at ?? null
    : null
  return {
    lastPassAt: typeof batch.at === 'string' ? batch.at : null,
    lastPassCommit: typeof batch.green === 'string' ? batch.green : null,
    failingSince,
    lastRun: last === null ? null : { n: last.n, at: last.ts, result: last.result, summary: last.summary ?? '' },
  }
}

/**
 * `localBusy` (section 10, section 6.4): the time within a window that a worker of a runner that is not
 * frontier was generating, from `attempt.end`: its run (`ms`, ending at the event's time) minus
 * `toolWaitMs`, the part with a tool call outstanding. A run that straddles the window's start counts in
 * proportion. `share` divides by the window's length (all time: from the first journal event).
 * @param {readonly object[]} events journal events, oldest first
 * @param {{ since?: number | null, now: number, isFrontier: (runner: string) => boolean }} options
 * @returns {{ ms: number, share: number | null }}
 */
export function localBusyTime(events, { since = null, now, isFrontier }) {
  const first = events.map((event) => Date.parse(event?.ts)).find((at) => Number.isFinite(at)) ?? now
  const start = since ?? first
  let ms = 0
  for (const event of events) {
    if (event?.type !== 'attempt.end' || event.resumed === true || event.reconciled === true) continue
    if (typeof event.runner !== 'string' || isFrontier(event.runner)) continue
    const runMs = Number.isFinite(event.ms) ? event.ms : 0
    if (runMs <= 0) continue
    const end = Date.parse(event.ts)
    if (!Number.isFinite(end)) continue
    const from = end - runMs
    const inside = Math.max(0, Math.min(end, now) - Math.max(from, start))
    if (inside === 0) continue
    const generating = Math.max(0, runMs - (Number.isFinite(event.toolWaitMs) ? event.toolWaitMs : 0))
    ms += generating * (inside / runMs)
  }
  const length = Math.max(0, now - start)
  return { ms: Math.round(ms), share: length === 0 ? null : ratio(ms, length) }
}

/**
 * @param {number | null} value
 * @returns {string} a number for a human: `n/a` for null, at most two decimals otherwise
 */
export function showNumber(value) {
  if (value === null || value === undefined) return 'n/a'
  return Number.isInteger(value) ? String(value) : value.toFixed(2)
}

/**
 * @param {Record<string, number>} counts
 * @returns {string} the non-zero counts as `name n, name n`, or `none`
 */
function showCounts(counts) {
  const parts = Object.entries(counts).filter(([, n]) => n > 0).map(([name, n]) => `${name} ${n}`)
  return parts.length === 0 ? 'none' : parts.join(', ')
}

/**
 * The metrics as text, one metric per line with the all-time value and the last-24-hours value
 * (`ratchet metrics`, `CHECKPOINT.md`).
 * @param {Awaited<ReturnType<typeof computeMetrics>>} metrics
 * @returns {string[]} lines, without a heading
 */
export function metricsLines(metrics) {
  const { allTime: all, last24h: day } = metrics
  const row = (name, pick) => `- ${name}: ${pick(all)} | ${pick(day)}`
  const verifier = (window) => {
    const v = window.verifier
    const c = v.counterexamples
    return `verdicts ${showCounts(v.verdicts)}; counterexamples reproduced ${c.reproduced}, invalid ${c.invalid}, not reproduced ${c.notReproduced}, undetermined ${c.undetermined}; objections ${v.objections}`
  }
  return [
    `Each line: all time | last ${metrics.window.hours} hours.`,
    row('attempts', (w) => showNumber(w.attempts)),
    row('accepted', (w) => showNumber(w.accepted)),
    ...(all.planning && day.planning ? [row('planner outcomes', (w) => showCounts(w.planning))] : []),
    row('falseDoneRate', (w) => showNumber(w.falseDoneRate)),
    row('acceptRate', (w) => showNumber(w.acceptRate)),
    row('wastedRunRate', (w) => showNumber(w.wastedRunRate)),
    row('tamperEvents', (w) => showNumber(w.tamperEvents)),
    row('scopeViolations', (w) => showNumber(w.scopeViolations)),
    row('tooLarge', (w) => showNumber(w.tooLarge)),
    row('kills', (w) => showCounts(w.kills)),
    row('verifier', verifier),
    row('unsupportedFindings', (w) => showNumber(w.unsupportedFindings)),
    row('churnRatio', (w) => showNumber(w.churnRatio)),
    row('netLinesPerAccepted', (w) => showNumber(w.netLinesPerAccepted)),
    row('secondsPerAccepted', (w) => showNumber(w.secondsPerAccepted)),
    ...(all.stoppedForHuman === undefined ? [] : [
      row('stoppedForHuman', (w) => `${showDuration(w.stoppedForHuman.ms)} (${showNumber(w.stoppedForHuman.share)} of the time${w.stoppedForHuman.now ? ', stopped now' : ''})`),
      row('stoppedOther', (w) => `${showDuration(w.stoppedOther.ms)}${w.stoppedOther.now ? ' (stopped now)' : ''}`),
    ]),
    ...(all.localBusy === undefined ? [] : [row('localBusy', (w) => `${showDuration(w.localBusy.ms)} (${showNumber(w.localBusy.share)} of the time; target 0.9)`)]),
    ...(all.reviewMinutes === undefined ? [] : [row('reviewMinutes', (w) => `${w.reviewMinutes.reviews} reviews, median ${showNumber(w.reviewMinutes.median)}, total ${showNumber(w.reviewMinutes.total)}`)]),
    `- ticksSinceAccept: ${metrics.ticksSinceAccept}`,
    `- humanQueue: ${metrics.humanQueue.awaitingReview} awaiting review, ${metrics.humanQueue.openEscalations} open escalations`,
    ...(metrics.reviewQueue === undefined ? [] : [`- reviewQueue: oldest ${metrics.reviewQueue.oldestAgeSeconds === null ? 'unknown' : showDuration(metrics.reviewQueue.oldestAgeSeconds * 1000)} (accepted ${metrics.reviewQueue.oldestAcceptedAt ?? 'unknown'}), ${metrics.reviewQueue.undatedAccepted} without a valid acceptance date; ${metrics.reviewQueue.reviewedLast24Hours} acknowledged in the last 24 hours of retained journal, last ${metrics.reviewQueue.lastReviewedAt ?? 'never'}`]),
    `- frontier (${metrics.frontier.day}): ${metrics.frontier.calls} calls, ${showNumber(metrics.frontier.usd)} dollars`,
    ...(metrics.suite === undefined ? [] : [`- suite: last passed ${metrics.suite.lastPassAt ?? 'never'}${metrics.suite.failingSince === null ? '' : `; failing since ${metrics.suite.failingSince}`}`]),
    ...(metrics.suiteTime === undefined || metrics.suiteTime.lastMs === null ? [] : [`- suiteTime: the full suite took ${showDuration(metrics.suiteTime.lastMs)} at its newest run, ${showDuration(metrics.suiteTime.firstMs)} at its first (${metrics.suiteTime.runs} runs; median of the newest five ${showDuration(metrics.suiteTime.medianMs)})`]),
    ...(metrics.attention === undefined ? [] : [`- attention: over ${metrics.attention.runs} worker runs, a median of ${showNumber(metrics.attention.calls)} tool calls, ${showNumber(metrics.attention.callsBeforeFirstWrite)} before the first change; ${metrics.attention.reachedPass} reached a passing check and ${metrics.attention.wroteAfterPass} kept changing files after it; ${showNumber(metrics.attention.afterPassShare)} of all calls came after a passing check`]),
    ...(metrics.teeth === undefined ? [] : [`- teeth: of ${metrics.teeth.tasks} accepted tasks whose own check was tried against planted bugs, ${metrics.teeth.withoutTeeth} caught none; median share caught ${showNumber(metrics.teeth.median)}`]),
  ]
}

/**
 * The headline metrics on one line, for the digest.
 * @param {Awaited<ReturnType<typeof computeMetrics>>} metrics
 * @returns {string}
 */
export function metricsHeadline(metrics) {
  const { allTime: all, last24h: day } = metrics
  const both = (pick) => `${showNumber(pick(all))}/${showNumber(pick(day))}`
  return [
    `attempts ${both((w) => w.attempts)}`,
    `accepted ${both((w) => w.accepted)}`,
    `falseDoneRate ${both((w) => w.falseDoneRate)}`,
    `acceptRate ${both((w) => w.acceptRate)}`,
    `wastedRunRate ${both((w) => w.wastedRunRate)}`,
    `churnRatio ${both((w) => w.churnRatio)}`,
    ...(day.stoppedForHuman === undefined ? [] : [`stopped for operator action ${showDuration(day.stoppedForHuman.ms)} in ${metrics.window.hours} h`]),
    ...(day.localBusy === undefined || day.localBusy.share === null ? [] : [`local model busy ${Math.round(day.localBusy.share * 100)}% of the last ${metrics.window.hours} h`]),
    `ticksSinceAccept ${metrics.ticksSinceAccept}`,
    `frontier today ${metrics.frontier.calls} calls, ${showNumber(metrics.frontier.usd)} dollars`,
  ].join('; ')
}
