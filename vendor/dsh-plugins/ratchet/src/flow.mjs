/**
 * Flow measures (FLOW.md F2): how work moves through the supervisor, computed from the journal alone. Pure
 * functions of the events and a window; nothing here reads the ledger or decides anything.
 *
 * The journal already tells cycle boundaries (`tick.start` and its closing event), attempts, integration,
 * the batched suite, task status changes and human actions. Three fields were added where it could not tell:
 * `tick.end.phases` (milliseconds per step of the cycle), `human.action.waitedMs` (how long a command waited
 * for the supervisor lock; absent means it did not wait) and `attempt.end.ranAt`/`ranTo` (when the worker's
 * run started and ended). Older journals lack them; each measure says what it was computed from.
 */
import { isObject } from './records.mjs'

/** Events that close the cycle a `tick.start` opened. */
const CLOSING = Object.freeze(new Set(['tick.end', 'tick.idle', 'tick.skipped', 'tick.stopped', 'tick.error']))
/** Closing events of a cycle that did no work. */
const IDLE_CLOSING = Object.freeze(new Set(['tick.idle', 'tick.skipped']))
const HOUR_MS = 3_600_000

/** The version of the document `flowMeasures` returns; a client reads fields by this number. */
export const FLOW_VERSION = 1

/**
 * The value at quantile `q` of sorted numbers (nearest rank), or null for none.
 * @param {readonly number[]} sorted ascending
 * @param {number} q 0 to 1
 * @returns {number | null}
 */
export function quantile(sorted, q) {
  if (sorted.length === 0) return null
  const rank = Math.max(1, Math.ceil(q * sorted.length))
  return sorted[Math.min(sorted.length, rank) - 1]
}

/**
 * Count, median, 90th or 95th percentile and worst of durations in milliseconds.
 * @param {number[]} values
 * @param {number} [high] the upper quantile reported as `p<high*100>Ms`
 * @returns {{ count: number, medianMs: number | null, highMs: number | null, worstMs: number | null }}
 */
function spread(values, high) {
  const sorted = [...values].sort((a, b) => a - b)
  return { count: sorted.length, medianMs: quantile(sorted, 0.5), highMs: quantile(sorted, high), worstMs: sorted.at(-1) ?? null }
}

/**
 * @param {unknown} ts
 * @returns {number | null} epoch milliseconds, or null when `ts` is not a time
 */
function timeOf(ts) {
  const ms = typeof ts === 'string' ? Date.parse(ts) : NaN
  return Number.isFinite(ms) ? ms : null
}

/**
 * The length of `[from, to)` inside `[lo, hi)`.
 * @returns {number}
 */
function overlap(from, to, lo, hi) {
  return Math.max(0, Math.min(to, hi) - Math.max(from, lo))
}

/**
 * A ratio rounded to three places, or null when the denominator is zero.
 * @returns {number | null}
 */
function share(part, whole) {
  return whole > 0 ? Math.round((part / whole) * 1000) / 1000 : null
}

/**
 * The cycles of the journal: one per `tick.start`, ended by its closing event (matched by tick number, or the
 * next closing event without one), or, for a cycle that never closed (a crash), by the last event before the
 * next `tick.start`. The last cycle, when it has not closed, is running: with `now` it ends then
 * (`running: true`), without it at its last event.
 * @param {readonly object[]} events oldest first
 * @param {{ now?: number | null }} [options]
 * @returns {{ tick: number | null, from: number, to: number, working: boolean, running: boolean, phases: Record<string, number> | null }[]}
 */
export function cyclesOf(events, { now = null } = {}) {
  const cycles = []
  let open = null
  let lastAt = null
  const close = (to, working, phases = null, running = false) => {
    cycles.push({ tick: open.tick, from: open.from, to: Math.max(open.from, to), working, running, phases })
    open = null
  }
  for (const event of events) {
    const at = timeOf(event?.ts)
    if (at === null) continue
    if (event.type === 'tick.start') {
      if (open !== null) close(lastAt ?? at, true)
      open = { tick: Number.isInteger(event.tick) ? event.tick : null, from: at }
    } else if (CLOSING.has(event.type) && open !== null && (!Number.isInteger(event.tick) || open.tick === null || event.tick === open.tick)) {
      const phases = isObject(event.phases) ? event.phases : null
      close(at, !IDLE_CLOSING.has(event.type), phases)
    }
    lastAt = at
  }
  if (open !== null) {
    if (Number.isFinite(now)) close(now, true, null, true)
    else close(lastAt ?? open.from, true)
  }
  return cycles
}

/**
 * Sweep interval marks over `[from, to)`: the time spent at each level, the highest level, and the integral
 * of the level capped at `cap`.
 * @param {[number, number][]} marks `[at, +1 | -1]`
 * @param {number} from
 * @param {number} to
 * @param {number} cap
 * @returns {{ msAt: Map<number, number>, max: number, cappedMs: number }}
 */
function sweep(marks, from, to, cap) {
  const sorted = [...marks].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const msAt = new Map()
  let level = 0
  let max = 0
  let cappedMs = 0
  let previous = from
  const add = (until) => {
    if (until <= previous) return
    msAt.set(level, (msAt.get(level) ?? 0) + (until - previous))
    cappedMs += Math.min(level, cap) * (until - previous)
    previous = until
  }
  for (const [at, step] of sorted) {
    add(at)
    level += step
    max = Math.max(max, level)
  }
  add(to)
  return { msAt, max, cappedMs }
}

/**
 * A duration in minutes, hours or days (`90m`, `6h`, `1.5d`), as `--since` and `pause --for` take it.
 * @param {string} value
 * @returns {number | null} milliseconds, or null when the value is not such a duration
 */
export function durationMs(value) {
  const match = /^(\d+(?:\.\d+)?)\s*([mhd])$/.exec(String(value).trim())
  return match === null ? null : Number(match[1]) * { m: 60_000, h: HOUR_MS, d: 24 * HOUR_MS }[match[2]]
}

/**
 * Parse a `--since` value: an ISO time, or a duration back from `now` (`90m`, `6h`, `3d`).
 * @param {string} value
 * @param {number} now epoch milliseconds
 * @returns {number} epoch milliseconds
 * @throws {TypeError} when the value is neither
 */
export function parseSince(value, now) {
  const text = String(value).trim()
  const relative = durationMs(text)
  if (relative !== null) return now - relative
  // Only a full ISO time: Date.parse would take "90" for 1990 and "6" for June 2001.
  const at = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text) ? timeOf(text) : null
  if (at === null) throw new TypeError(`--since must be an ISO time or a duration such as 90m, 6h or 3d (an ISO time has a date and a time: 2026-11-19T08:00Z), got ${JSON.stringify(value)}`)
  return at
}

/**
 * @param {string} taskId
 * @param {number} attempt
 * @returns {string}
 */
function keyOf(taskId, attempt) {
  return `${taskId}#${attempt}`
}

/** Summarize completed cycles separately from the lock time of one still running. */
function cycleMeasures(events, from, to) {
  const cycles = cyclesOf(events, { now: to }).filter((cycle) => cycle.to >= from && cycle.from <= to)
  let heldMs = 0
  for (const cycle of cycles) heldMs += overlap(cycle.from, cycle.to, from, to)
  // A running cycle holds the lock until now; its length is not known yet.
  const working = cycles.filter((cycle) => cycle.working && !cycle.running && cycle.from >= from)
  const lengths = spread(working.map((cycle) => cycle.to - cycle.from), 0.9)
  const phaseTotals = new Map()
  const phaseRuns = new Map()
  let phased = 0
  for (const cycle of working) {
    if (cycle.phases === null) continue
    phased += 1
    for (const [step, ms] of Object.entries(cycle.phases)) {
      if (!Number.isFinite(ms) || ms < 0) continue
      phaseTotals.set(step, (phaseTotals.get(step) ?? 0) + ms)
      if (!phaseRuns.has(step)) phaseRuns.set(step, [])
      phaseRuns.get(step).push(ms)
    }
  }
  const phasedTotal = [...phaseTotals.values()].reduce((sum, ms) => sum + ms, 0)
  const phases = [...phaseTotals.entries()]
    .map(([step, totalMs]) => ({ step, totalMs, share: share(totalMs, phasedTotal), medianMs: quantile(phaseRuns.get(step).sort((a, b) => a - b), 0.5) }))
    .sort((a, b) => b.totalMs - a.totalMs || a.step.localeCompare(b.step))
  return { cycles, heldMs, lengths, phased, phases }
}

/** Group waits by action. A zero wait counts as a command but not as a blocked operator. */
function commandMeasures(commands) {
  const byAction = new Map()
  const allWaits = []
  for (const event of commands) {
    const waited = Number.isFinite(event.waitedMs) && event.waitedMs > 0 ? event.waitedMs : 0
    allWaits.push(waited)
    if (!byAction.has(event.action)) byAction.set(event.action, [])
    byAction.get(event.action).push(waited)
  }
  // The wait of those that waited: a command that found the lock free says nothing of how long one waits.
  const commandSpread = (waits) => {
    const waited = waits.filter((ms) => ms > 0)
    const { medianMs, highMs, worstMs } = spread(waited, 0.95)
    return { count: waits.length, waited: waited.length, medianMs, p95Ms: highMs, worstMs }
  }
  const actions = [...byAction.entries()]
    .map(([action, waits]) => ({ action, ...commandSpread(waits) }))
    .sort((a, b) => (b.worstMs ?? 0) - (a.worstMs ?? 0) || b.count - a.count || a.action.localeCompare(b.action))
  return { ...commandSpread(allWaits), byAction: actions }
}

/**
 * Group records in one pass. Starts and readiness can predate the window. A late review
 * supersedes the attempt outcome but never supplies a second worker run.
 */
function collectWork(events, from, to) {
  const starts = new Map()
  const ends = new Map()
  const runEnds = new Map()
  const readySince = new Map()
  const readyWaits = []
  const areaOfTask = new Map()
  const commands = []
  const integrations = []
  const batches = []
  const testing = { checksMs: 0, gateSuiteMs: 0, gates: 0, tipMs: 0, tipRuns: 0, misses: 0 }
  for (const event of events) {
    if (event?.type === 'task.area' && typeof event.taskId === 'string') areaOfTask.set(event.taskId, event.area ?? null)
    const at = timeOf(event?.ts)
    if (at === null) continue
    const inWindow = at >= from && at <= to
    if (typeof event.taskId === 'string') {
      if (event.type === 'task.status') {
        if (event.to === 'ready') readySince.set(event.taskId, at)
        else if (event.from === 'ready' && event.to !== 'running') readySince.delete(event.taskId)
      } else if (event.type === 'attempt.start') {
        if (readySince.has(event.taskId)) {
          if (inWindow) readyWaits.push(Math.max(0, at - readySince.get(event.taskId)))
          readySince.delete(event.taskId)
        }
        if (Number.isInteger(event.attempt)) starts.set(keyOf(event.taskId, event.attempt), { at, event })
      } else if (event.type === 'attempt.end' && Number.isInteger(event.attempt)) {
        const key = keyOf(event.taskId, event.attempt)
        ends.set(key, { at, event })
        if (event.resumed !== true && !runEnds.has(key)) runEnds.set(key, { at, event })
      }
    }
    if (!inWindow) continue
    if (event.type === 'human.action' && typeof event.action === 'string') commands.push(event)
    else if (event.type === 'integrate.result') integrations.push({ event, at })
    else if (event.type === 'batch.result') batches.push(event)
    else if (event.type === 'gate.result' && isObject(event.testMs)) {
      testing.gates += 1
      if (Number.isFinite(event.testMs.checks)) testing.checksMs += event.testMs.checks
      if (Number.isFinite(event.testMs.suite)) testing.gateSuiteMs += event.testMs.suite
    } else if (event.type === 'suite.measured' && Number.isFinite(event.ms)) {
      testing.tipRuns += 1
      testing.tipMs += event.ms
    } else if (event.type === 'selection.miss') testing.misses += 1
  }
  return { starts, ends, runEnds, readyWaits, areaOfTask, commands, integrations, batches, testing }
}

/** Clip attempts and worker runs independently. Gated time consumes no worker slot. */
function workerTiming({ starts, ends, runEnds }, from, to, slots) {
  const runOf = (key) => {
    const end = runEnds.get(key)?.event
    const ranAt = timeOf(end?.ranAt)
    const ranTo = timeOf(end?.ranTo)
    if (ranAt !== null && ranTo !== null && ranTo >= ranAt) return { from: ranAt, to: ranTo, measured: true }
    const start = starts.get(key)
    const ms = end?.ms
    if (start === undefined || !Number.isFinite(ms) || ms <= 0) return null
    return { from: start.at, to: start.at + ms, measured: false }
  }

  // Flows in flight: an attempt is in flight from its start to its end (or the end of the window). Worker
  // runs use slots: never more than there are, so runs estimated from their length (which start too early
  // when the attempt waited for its slot) are not counted twice.
  const flowMarks = []
  const runMarks = []
  let measuredRuns = 0
  let estimatedRuns = 0
  for (const [key, start] of starts) {
    const lo = Math.max(start.at, from)
    const hi = Math.min(ends.get(key)?.at ?? to, to)
    if (hi > lo) flowMarks.push([lo, 1], [hi, -1])
    const run = runOf(key)
    if (run === null || overlap(run.from, run.to, from, to) <= 0) continue
    runMarks.push([Math.max(run.from, from), 1], [Math.min(run.to, to), -1])
    if (run.measured) measuredRuns += 1
    else estimatedRuns += 1
  }
  const flowsSwept = sweep(flowMarks, from, to, Infinity)
  const runsSwept = sweep(runMarks, from, to, slots)
  const usedMs = runsSwept.cappedMs
  // An attempt's wait for a runner slot: from its start to its run's start (`ranAt`; measured runs only).
  const slotWaits = []
  for (const [key, start] of starts) {
    const ranAt = timeOf(runEnds.get(key)?.event?.ranAt)
    if (ranAt !== null && start.at >= from && start.at <= to) slotWaits.push(Math.max(0, ranAt - start.at))
  }
  return { runOf, slotWaits, flowsSwept, usedMs, measuredRuns, estimatedRuns }
}

/** Count final outcomes, replays and reverts in the selected window. */
function outcomesOf({ ends, integrations, batches, areaOfTask }, runOf, from, to) {
  // FLOW.md F3.1: conflicts and replays per pair of areas, reverts per area; only when the journal names areas.
  const pairs = new Map()
  const pairOf = (a, b) => {
    const names = [a ?? 'none', b ?? 'none'].sort()
    const key = names.join('\0')
    if (!pairs.has(key)) pairs.set(key, { areas: names, conflicts: 0, replays: 0 })
    return pairs.get(key)
  }
  const triesOfAccepted = []
  let attempts = 0
  let conflicts = 0
  for (const { at, event } of ends.values()) {
    if (at < from || at > to) continue
    attempts += 1
    if (event.outcome === 'accepted') triesOfAccepted.push(event.attempt)
    if (event.outcome === 'integration-conflict') {
      conflicts += 1
      for (const other of event.areas?.others ?? []) pairOf(event.areas.own, other).conflicts += 1
    }
  }
  const accepted = triesOfAccepted.length
  let replayed = 0
  const toIntegrated = []
  for (const { event, at } of integrations) {
    if (event.replayed === true) {
      replayed += 1
      for (const other of event.areas?.others ?? []) pairOf(event.areas.own, other).replays += 1
    }
    const run = typeof event.taskId === 'string' && Number.isInteger(event.attempt) ? runOf(keyOf(event.taskId, event.attempt)) : null
    if (run !== null) toIntegrated.push(Math.max(0, at - run.to))
  }
  let suiteFailed = 0
  const reverted = []
  for (const event of batches) {
    if (event.result === 'fail') suiteFailed += 1
    for (const id of Array.isArray(event.reverted) ? event.reverted : []) if (typeof id === 'string') reverted.push(id)
  }

  const revertsByArea = new Map()
  for (const id of reverted) {
    if (!areaOfTask.has(id)) continue
    const name = areaOfTask.get(id) ?? 'none'
    revertsByArea.set(name, (revertsByArea.get(name) ?? 0) + 1)
  }
  const areas = pairs.size > 0 || revertsByArea.size > 0 ? { pairs: [...pairs.values()], reverts: Object.fromEntries(revertsByArea) } : null
  return {
    triesOfAccepted, attempts, conflicts, accepted, integrated: integrations.length, replayed, toIntegrated,
    suiteRuns: batches.length, suiteFailed, reverted, areas,
  }
}

/** Distribute work across the hours it actually occupied. */
function hourlyWork(cycles, { starts, ends }, from, to) {
  // The window hour by hour: lock share, attempts started, accepted, mean flows in flight. Each interval is
  // spread over the hours it spans, so this is linear in the events.
  const hourCount = Math.ceil((to - from) / HOUR_MS)
  const held = new Array(hourCount).fill(0)
  const flowing = new Array(hourCount).fill(0)
  const startedIn = new Array(hourCount).fill(0)
  const acceptedIn = new Array(hourCount).fill(0)
  const spreadOver = (buckets, lo, hi) => {
    const a = Math.max(lo, from)
    const b = Math.min(hi, to)
    for (let hour = Math.floor((a - from) / HOUR_MS); b > a && hour < hourCount; hour += 1) {
      const start = from + hour * HOUR_MS
      if (start >= b) break
      buckets[hour] += overlap(a, b, start, Math.min(to, start + HOUR_MS))
    }
  }
  const bucketOf = (ms) => (ms >= from && ms < to ? Math.floor((ms - from) / HOUR_MS) : -1)
  for (const cycle of cycles) spreadOver(held, cycle.from, cycle.to)
  for (const [key, start] of starts) {
    spreadOver(flowing, start.at, ends.get(key)?.at ?? to)
    const hour = bucketOf(start.at)
    if (hour >= 0) startedIn[hour] += 1
  }
  for (const { at, event } of ends.values()) {
    const hour = bucketOf(at)
    if (event.outcome === 'accepted' && hour >= 0) acceptedIn[hour] += 1
  }
  return held.map((ms, hour) => {
    const length = Math.min(to, from + (hour + 1) * HOUR_MS) - (from + hour * HOUR_MS)
    return { from: new Date(from + hour * HOUR_MS).toISOString(), lockShare: share(ms, length), started: startedIn[hour], accepted: acceptedIn[hour], meanInFlight: share(flowing[hour], length) }
  })
}

/**
 * The flow measures of FLOW.md F2 over a window of the journal.
 *
 * @param {readonly object[]} events journal events, oldest first
 * @param {object} [options]
 * @param {number | null} [options.since] start of the window in epoch milliseconds; null: the first event
 * @param {number} options.now end of the window in epoch milliseconds
 * @param {number} [options.slots] worker slots available (`parallel.max` as configured)
 * @returns {object} the document described in FLOW.md F2 (version `FLOW_VERSION`)
 */
export function flowMeasures(events, { since = null, now, slots = 1 } = {}) {
  if (!Number.isFinite(now)) throw new TypeError('flowMeasures: now must be epoch milliseconds')
  const first = events.find((event) => timeOf(event?.ts) !== null)
  const firstAt = first === undefined ? now : timeOf(first.ts)
  // Nothing is known before the journal's first event: a window cannot start earlier.
  const from = Math.min(now, Math.max(since ?? firstAt, firstAt))
  const to = Math.max(from, now)
  const windowMs = to - from
  const { cycles, heldMs, lengths, phased, phases } = cycleMeasures(events, from, to)
  const work = collectWork(events, from, to)
  const { readyWaits, testing } = work
  const { runOf, slotWaits, flowsSwept, usedMs, measuredRuns, estimatedRuns } = workerTiming(work, from, to, slots)
  const {
    triesOfAccepted, attempts, conflicts, accepted, integrated, replayed, toIntegrated,
    suiteRuns, suiteFailed, reverted, areas,
  } = outcomesOf(work, runOf, from, to)
  const tryMs = testing.checksMs + testing.gateSuiteMs
  const hours = hourlyWork(cycles, work, from, to)
  const sortedTries = [...triesOfAccepted].sort((a, b) => a - b)
  const ready = spread(readyWaits, 0.95)
  const slotWait = spread(slotWaits, 0.95)
  const integration = spread(toIntegrated, 0.9)
  return {
    version: FLOW_VERSION,
    window: { from: new Date(from).toISOString(), to: new Date(to).toISOString(), ms: windowMs },
    lock: { cycles: cycles.length, working: cycles.filter((cycle) => cycle.working).length, heldMs, share: share(heldMs, windowMs) },
    cycles: { working: lengths.count, running: cycles.filter((cycle) => cycle.running).length, medianMs: lengths.medianMs, p90Ms: lengths.highMs, longestMs: lengths.worstMs, phased, phases },
    commands: commandMeasures(work.commands),
    flows: {
      maxInFlight: flowsSwept.max,
      meanInFlight: share(flowsSwept.cappedMs, windowMs),
      msAt: Object.fromEntries([...flowsSwept.msAt.entries()].sort((a, b) => a[0] - b[0]).map(([n, ms]) => [String(n), ms])),
    },
    slots: { available: slots, usedMs, share: share(usedMs, slots * windowMs), measuredRuns, estimatedRuns },
    readyWait: { count: ready.count, medianMs: ready.medianMs, p95Ms: ready.highMs, worstMs: ready.worstMs },
    slotWait: { count: slotWait.count, medianMs: slotWait.medianMs, p95Ms: slotWait.highMs, worstMs: slotWait.worstMs },
    tries: { attempts, accepted, perAccepted: share(sortedTries.reduce((sum, n) => sum + n, 0), accepted), medianPerAccepted: quantile(sortedTries, 0.5) },
    integration: { integrated, replayed, conflicts, replayedPerAccepted: share(replayed, accepted), conflictsPerAccepted: share(conflicts, accepted) },
    toIntegrated: { count: integration.count, medianMs: integration.medianMs, p90Ms: integration.highMs, worstMs: integration.worstMs },
    suite: { runs: suiteRuns, failed: suiteFailed, reverts: reverted.length, reverted },
    tests: {
      inTries: { ms: tryMs, checksMs: testing.checksMs, suiteMs: testing.gateSuiteMs, gates: testing.gates },
      onTips: { ms: testing.tipMs, runs: testing.tipRuns },
      perAccepted: accepted === 0 ? null : { inTriesMs: Math.round(tryMs / accepted), onTipsMs: Math.round(testing.tipMs / accepted) },
      share: share(tryMs + testing.tipMs, windowMs),
      selectionMisses: testing.misses,
    },
    hours,
    ...(areas === null ? {} : { areas }),
  }
}

/**
 * A duration for a person: `45 s`, `12.5 min`, `3.2 h`.
 * @param {number | null} ms
 * @returns {string}
 */
export function showDuration(ms) {
  if (ms === null || !Number.isFinite(ms)) return 'n/a'
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`
  if (ms < HOUR_MS) return `${Math.round(ms / 6000) / 10} min`
  return `${Math.round(ms / 360_000) / 10} h`
}

/**
 * @param {number | null} value a share 0 to 1
 * @returns {string}
 */
function percent(value) {
  return value === null ? 'n/a' : `${Math.round(value * 100)}%`
}

/**
 * The one line of the digest (FLOW.md F2).
 * @param {object} flow `flowMeasures(...)`
 * @returns {string}
 */
export function flowHeadline(flow) {
  const { lock, cycles, commands, readyWait, tries } = flow
  const parts = [
    `cycles held the lock ${percent(lock.share)} of the time`,
    cycles.working === 0 ? 'no working cycle' : `${cycles.working} working, median ${showDuration(cycles.medianMs)}, longest ${showDuration(cycles.longestMs)}`,
    commands.waited === 0 ? `${commands.count} commands, none waited` : `${commands.waited} of ${commands.count} commands waited, median ${showDuration(commands.medianMs)}, worst ${showDuration(commands.worstMs)}`,
  ]
  if (readyWait.count > 0) parts.push(`ready to started median ${showDuration(readyWait.medianMs)}`)
  if (tries.accepted > 0) parts.push(`${tries.perAccepted} tries per accepted task`)
  return parts.join('; ')
}

/**
 * FLOW.md F11.8: what testing cost, in one line.
 * @param {object} tests `flowMeasures(...).tests`
 * @returns {string}
 */
function testsLine(tests) {
  const per = tests.perAccepted === null ? '' : `; per accepted task ${showDuration(tests.perAccepted.inTriesMs)} in tries, ${showDuration(tests.perAccepted.onTipsMs)} on tips`
  return `testing: ${showDuration(tests.inTries.ms)} in ${tests.inTries.gates} done gates (checks ${showDuration(tests.inTries.checksMs)}, suite ${showDuration(tests.inTries.suiteMs)}), ${showDuration(tests.onTips.ms)} in ${tests.onTips.runs} runs of the suite on tips${per}; ${percent(tests.share)} of the window; ${tests.selectionMisses} selection misses`
}

/**
 * The lines `ratchet flow` prints.
 * @param {object} flow `flowMeasures(...)`
 * @returns {string[]}
 */
export function flowLines(flow) {
  const { window, lock, cycles, commands, flows, slots, readyWait, tries, integration, toIntegrated, suite } = flow
  const lines = [
    `flow from ${window.from} to ${window.to} (${showDuration(window.ms)})`,
    `lock: cycles held it ${percent(lock.share)} of the time (${showDuration(lock.heldMs)}; ${lock.cycles} cycles, ${lock.working} working)`,
    cycles.working === 0
      ? `working cycles: none${cycles.running > 0 ? ' finished (one is running)' : ''}`
      : `working cycles: ${cycles.working}, median ${showDuration(cycles.medianMs)}, 90th ${showDuration(cycles.p90Ms)}, longest ${showDuration(cycles.longestMs)}`,
  ]
  if (cycles.phases.length > 0) {
    lines.push(`  by step (${cycles.phased} cycles that recorded them): ${cycles.phases.slice(0, 8).map((phase) => `${phase.step} ${percent(phase.share)}`).join(', ')}`)
  }
  lines.push(`operator commands: ${commands.count}, ${commands.waited} waited for the lock; median ${showDuration(commands.medianMs)}, 95th ${showDuration(commands.p95Ms)}, worst ${showDuration(commands.worstMs)}`)
  for (const action of commands.byAction.filter((entry) => entry.waited > 0).slice(0, 8)) {
    lines.push(`  ${action.action}: ${action.waited} of ${action.count} waited; median ${showDuration(action.medianMs)}, worst ${showDuration(action.worstMs)}`)
  }
  lines.push(
    `flows in flight: at most ${flows.maxInFlight}, on average ${flows.meanInFlight ?? 'n/a'}`,
    `worker slots: ${slots.available} available, used ${percent(slots.share)} of the time${slots.estimatedRuns > 0 ? ` (${slots.estimatedRuns} runs estimated from their length)` : ''}`,
    `ready to started: ${readyWait.count === 0 ? 'none' : `median ${showDuration(readyWait.medianMs)}, 95th ${showDuration(readyWait.p95Ms)}, worst ${showDuration(readyWait.worstMs)}`}`,
    `started to running (a runner slot): ${flow.slotWait.count === 0 ? 'none measured' : `median ${showDuration(flow.slotWait.medianMs)}, 95th ${showDuration(flow.slotWait.p95Ms)}, worst ${showDuration(flow.slotWait.worstMs)}`}`,
    `attempts: ${tries.attempts}, accepted ${tries.accepted}${tries.accepted > 0 ? `, ${tries.perAccepted} tries per accepted task` : ''}`,
    `integration: ${integration.integrated} integrated, ${integration.replayed} replayed, ${integration.conflicts} conflicts`,
    ...(flow.areas === undefined ? [] : [`areas: ${flow.areas.pairs.length === 0 ? 'no conflict or replay between areas' : flow.areas.pairs.map((pair) => `${pair.areas.join(' × ')} ${pair.conflicts} conflicts, ${pair.replays} replays`).join('; ')}${Object.keys(flow.areas.reverts).length === 0 ? '' : `; reverted: ${Object.entries(flow.areas.reverts).map(([name, n]) => `${name} ${n}`).join(', ')}`}`]),
    `worker finished to integrated: ${toIntegrated.count === 0 ? 'none' : `median ${showDuration(toIntegrated.medianMs)}, 90th ${showDuration(toIntegrated.p90Ms)}, worst ${showDuration(toIntegrated.worstMs)}`}`,
    `full suite: ${suite.runs} runs, ${suite.failed} failed, ${suite.reverts} tasks reverted${suite.reverts > 0 ? ` (${suite.reverted.join(', ')})` : ''}`,
    testsLine(flow.tests),
  )
  return lines
}
