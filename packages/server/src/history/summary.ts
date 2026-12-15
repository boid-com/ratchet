/**
 * What happened between two moments (PRODUCT REV-9, "since you last looked"): counted by code from the
 * journal, never written by a model (P1). Pure: events in, summary out.
 *
 * Definitions (each list holds every event of its kind whose time lies in `[from, to)`):
 *  - accepted   each task whose status went to `accepted` or `satisfied`, once (a task taken back out and
 *               accepted again counts once, at its latest acceptance); the commit from that task's
 *               `integrate.result` nearest to it (Ratchet journals the status first, the integration after)
 *  - failed     `attempt.end` with an outcome other than `accepted`, `satisfied`, `verify-held`
 *  - asked      `escalation.open` (technical issues) and `discovery.proposed` (a plan for you to approve)
 *  - answered   `escalation.resolved` (by the actor of the `decide` that resolved it, else the supervisor),
 *               `discovery.answered` and `discovery.approved` (yours)
 *  - operator   `human.action`, `unhalt`, a `halt` a person gave (not the supervisor's own `crash-loop` or
 *               `integrity:` halts), `note.added` by a person (not the notes Ratchet writes itself, `from:
 *               "ratchet"`), and `decisions.changed` / `lessons.changed`
 *  - rollbacks  `batch.result` that took work back out (`reverted` not empty)
 *  - tries      `attempt.start`
 *  - stops      a halt from `halt` (or `halt.reported`'s `since`, or its first skipped cycle) to `unhalt`; a
 *               stall from `run.stalled`'s `since` to the next try started or ended or work integrated
 * Lists keep the newest `LIST_LIMIT` entries; `counts` has the totals.
 */
import type { JournalEvent, RunSummary, SpendPricing, StandingCause } from '@ratchet-ui/shared'

export const LIST_LIMIT = 200

/** The journal event types a summary reads (the others are not loaded at all). */
export const SUMMARY_TYPES = [
  'attempt.start',
  'attempt.end',
  'task.status',
  'integrate.result',
  'escalation.open',
  'escalation.resolved',
  'discovery.proposed',
  'discovery.answered',
  'discovery.approved',
  'human.action',
  'halt',
  'unhalt',
  'note.added',
  'decisions.changed',
  'lessons.changed',
  'batch.result',
  'halt.reported',
  'tick.skipped',
  'tick.error',
  'tick.end',
  'run.stalled',
] as const

/** The author of the notes Ratchet writes itself (`batch.mjs`). */
const RATCHET_AUTHOR = 'ratchet'

/** Outcomes of a try that are not a failure. */
const NOT_FAILED = new Set(['accepted', 'satisfied', 'verify-held'])

export interface BudgetSample {
  atMs: number
  day: string | null
  calls: number
  usd: number
}

export interface SummaryInput {
  fromMs: number
  toMs: number
  /** Journal events whose time lies in the window, oldest first. */
  events: readonly JournalEvent[]
  /** The time of the first mirrored journal event; null when none is mirrored. */
  coveredFromMs: number | null
  /** Task titles of today, by id. */
  titles: ReadonlyMap<string, string>
  /** Budget samples, oldest first: the last one at or before `fromMs` (when there is one) and those after. */
  budget: readonly BudgetSample[]
  /** Whether the calls Ratchet charges are cloud-model calls (`live/derive/pricing.ts`). */
  pricing: SpendPricing
}

const str = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null)
const int = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) ? value : null)
const iso = (ms: number) => new Date(ms).toISOString()
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

/** A halt the supervisor gave itself (`tick.mjs` haltSupervisor, `cli.mjs` integrity check). */
export function isSupervisorHalt(reason: string | null): boolean {
  return reason === 'crash-loop' || (reason?.startsWith('integrity:') ?? false)
}

/**
 * Why a halt stands, from its reason: Ratchet's own halts name themselves (an outside change, a crash loop, its
 * own internal error when the cycles before it ended in `tick.error`); any other reason is a person's.
 */
export function haltCauseOf(reason: string | null, afterErrors: boolean): StandingCause {
  if (reason?.startsWith('integrity:')) return 'outside-edit'
  if (reason === 'crash-loop') return afterErrors ? 'internal-error' : 'crash-loop'
  return reason === null || reason.trim() === '' ? 'halt' : 'person'
}

/** Events after which the run has moved (`tick.mjs` MOVED). */
const MOVED = new Set(['attempt.start', 'attempt.end', 'integrate.result'])

/** The stretches the run stood still in the window (see `stops` above). */
export function stopsOf(events: readonly JournalEvent[], fromMs: number, toMs: number): RunSummary['stops'] {
  const stops: RunSummary['stops'] = []
  type Open = { entry: RunSummary['stops'][number]; firstMs: number }
  let halt: Open | null = null
  let stall: Open | null = null
  let afterErrors = false
  const open = (kind: 'halted' | 'stalled', from: string | null, reason: string | null): Open => {
    const entry: RunSummary['stops'][number] = {
      kind,
      from,
      to: null,
      ms: 0,
      reason,
      cause: kind === 'stalled' ? 'stall' : haltCauseOf(reason, afterErrors),
      endedBy: null,
      skippedCycles: 0,
      reported: 0,
    }
    stops.push(entry)
    return { entry, firstMs: from === null ? fromMs : Date.parse(from) }
  }
  const close = (stretch: Open, at: string, by: string | null) => {
    stretch.entry.to = at
    stretch.entry.endedBy = by
    stretch.entry.ms = Math.max(0, Date.parse(at) - stretch.firstMs)
  }
  for (const event of events) {
    if (event.type === 'tick.error') afterErrors = true
    else if (event.type === 'tick.end') afterErrors = false
    switch (event.type) {
      case 'halt':
        halt ??= open('halted', event.ts, str(event.reason))
        break
      case 'halt.reported': {
        const since = str(event.since)
        halt ??= open('halted', since, str(event.reason))
        halt.entry.reported += 1
        // The line carries the HALT record's own time, which the journal's `halt` line can follow by a moment.
        if (since !== null && since !== halt.entry.from) {
          halt.entry.from = since
          halt.firstMs = Date.parse(since)
        }
        break
      }
      case 'tick.skipped':
        if (event.reason !== 'halt') break
        // Release da327fb writes only this while halted: a window that begins inside a halt starts it here.
        halt ??= open('halted', null, null)
        halt.entry.skippedCycles += 1
        break
      case 'unhalt':
        // A halt that began before the window, with no line of it inside: the stretch is its end.
        close(halt ?? open('halted', null, null), event.ts, str(event.by))
        halt = null
        break
      case 'run.stalled':
        stall ??= open('stalled', str(event.since), null)
        stall.entry.reported += 1
        break
      default:
        if (MOVED.has(event.type) && stall !== null) {
          close(stall, event.ts, null)
          stall = null
        }
    }
  }
  for (const stretch of [halt, stall]) if (stretch !== null) stretch.entry.ms = Math.max(0, toMs - stretch.firstMs)
  return stops
}

export function summarize(input: SummaryInput): RunSummary {
  const { events, titles } = input
  const title = (taskId: string | null) => (taskId === null ? null : (titles.get(taskId) ?? null))
  const accepted: RunSummary['accepted'] = []
  const failed: RunSummary['failed'] = []
  const asked: RunSummary['asked'] = []
  const answered: RunSummary['answered'] = []
  const operatorActions: RunSummary['operatorActions'] = []
  const rollbacks: RunSummary['rollbacks'] = []
  let tries = 0
  /** Each task's integrations (`seq`, commit): its work reaching the finished-work branch. */
  const integrated = new Map<string, { seq: number; commit: string }[]>()
  /** Who decided each question, from `human.action decide` (it follows `escalation.resolved`). */
  const deciders = new Map<string, string>()
  for (const event of events) {
    if (event.type === 'human.action' && event.action === 'decide' && typeof event.id === 'string')
      deciders.set(event.id, str(event.by) ?? 'human')
    const to = str(event.to)
    const taskId = str(event.taskId)
    if (event.type === 'integrate.result' && taskId !== null && to !== null && COMMIT.test(to))
      integrated.set(taskId, [...(integrated.get(taskId) ?? []), { seq: event.seq, commit: to }])
  }
  const commitNear = (taskId: string, seq: number) => {
    let best: { seq: number; commit: string } | null = null
    for (const entry of integrated.get(taskId) ?? [])
      if (best === null || Math.abs(entry.seq - seq) < Math.abs(best.seq - seq)) best = entry
    return best?.commit ?? null
  }

  for (const event of events) {
    const base = { seq: event.seq, at: event.ts }
    const taskId = str(event.taskId)
    switch (event.type) {
      case 'attempt.start':
        tries += 1
        break
      case 'task.status':
        if (taskId !== null && (event.to === 'accepted' || event.to === 'satisfied'))
          accepted.push({
            ...base,
            taskId,
            title: title(taskId),
            commit: event.to === 'accepted' ? commitNear(taskId, event.seq) : null,
            satisfied: event.to === 'satisfied',
          })
        break
      case 'attempt.end': {
        const outcome = str(event.outcome) ?? 'unknown'
        const attempt = int(event.attempt)
        if (taskId !== null && attempt !== null && attempt > 0 && !NOT_FAILED.has(outcome))
          failed.push({ ...base, taskId, title: title(taskId), attempt, outcome, killReason: str(event.killReason) })
        break
      }
      case 'escalation.open':
        if (typeof event.id === 'string')
          asked.push({ ...base, questionId: event.id, kind: str(event.kind) ?? 'unknown', taskId, lane: 'operator' })
        break
      case 'discovery.proposed':
        asked.push({ ...base, questionId: 'discovery:plan', kind: 'plan-review', taskId: null, lane: 'you' })
        break
      case 'escalation.resolved':
        if (typeof event.id === 'string')
          answered.push({
            ...base,
            questionId: event.id,
            kind: str(event.kind) ?? 'unknown',
            taskId,
            lane: 'operator',
            by: deciders.get(event.id) ?? 'supervisor',
          })
        break
      case 'discovery.answered':
        if (typeof event.id === 'string')
          answered.push({
            ...base,
            questionId: `discovery:${event.id}`,
            kind: 'client-question',
            taskId: null,
            lane: 'you',
            by: str(event.by) ?? 'human',
          })
        break
      case 'discovery.approved':
        answered.push({
          ...base,
          questionId: 'discovery:plan',
          kind: 'plan-review',
          taskId: null,
          lane: 'you',
          by: str(event.by) ?? 'human',
        })
        break
      case 'human.action':
        operatorActions.push({
          ...base,
          action: str(event.action) ?? 'unknown',
          by: str(event.by),
          taskId,
          questionId: event.action === 'decide' ? str(event.id) : null,
          detail: str(event.decision) ?? str(event.reason),
        })
        break
      case 'halt':
        if (!isSupervisorHalt(str(event.reason)))
          operatorActions.push({
            ...base,
            action: 'halt',
            by: str(event.by),
            taskId: null,
            questionId: null,
            detail: str(event.reason),
          })
        break
      case 'unhalt':
        operatorActions.push({
          ...base,
          action: 'unhalt',
          by: str(event.by),
          taskId: null,
          questionId: null,
          detail: null,
        })
        break
      case 'note.added':
        if (event.from === RATCHET_AUTHOR) break
        operatorActions.push({
          ...base,
          action: 'note',
          by: str(event.from) ?? str(event.by),
          taskId: null,
          questionId: null,
          detail: null,
        })
        break
      case 'decisions.changed':
      case 'lessons.changed':
        operatorActions.push({
          ...base,
          action: event.type === 'decisions.changed' ? 'decisions' : 'lessons',
          by: str(event.by),
          taskId: null,
          questionId: null,
          detail: str(event.change),
        })
        break
      case 'batch.result': {
        const reverted = Array.isArray(event.reverted)
          ? event.reverted.filter((id): id is string => typeof id === 'string')
          : []
        if (reverted.length > 0) rollbacks.push({ ...base, batch: int(event.n), culprit: str(event.culprit), reverted })
        break
      }
    }
  }
  const newest = <T>(list: T[]) => list.slice(-LIST_LIMIT)
  // A task accepted again after a revert is one finished task: its latest acceptance stands.
  const latest = new Map(accepted.map((entry) => [entry.taskId, entry]))
  accepted.splice(0, accepted.length, ...accepted.filter((entry) => latest.get(entry.taskId) === entry))
  return {
    from: iso(input.fromMs),
    to: iso(input.toMs),
    coveredFrom: input.coveredFromMs === null ? null : iso(Math.max(input.coveredFromMs, input.fromMs)),
    counts: {
      tries,
      accepted: accepted.length,
      failed: failed.length,
      asked: asked.length,
      answered: answered.length,
      operatorActions: operatorActions.length,
      rollbacks: rollbacks.length,
    },
    accepted: newest(accepted),
    failed: newest(failed),
    asked: newest(asked),
    answered: newest(answered),
    operatorActions: newest(operatorActions),
    rollbacks: newest(rollbacks),
    stops: newest(stopsOf(events, input.fromMs, input.toMs)),
    spend: spendBetween(input.budget, input.fromMs, input.toMs, input.pricing),
  }
}

/**
 * Charged calls and their price between two moments from budget samples. Ratchet counts per UTC day and starts each day at
 * zero, so within a day the growth counts, and the first sample of a new day counts whole. `complete` is
 * false when no sample precedes the window (the server was not watching at its start).
 */
export function spendBetween(
  samples: readonly BudgetSample[],
  fromMs: number,
  toMs: number,
  pricing: SpendPricing,
): RunSummary['spend'] {
  if (samples.length === 0) return null
  let previous = samples.findLast((sample) => sample.atMs <= fromMs) ?? null
  const complete = previous !== null
  let calls = 0
  let usd = 0
  for (const sample of samples) {
    if (sample.atMs <= fromMs || sample.atMs > toMs) continue
    if (previous === null) {
      // The first sample the server saw: only what follows it can be counted.
      previous = sample
      continue
    }
    if (sample.day === previous.day) {
      calls += sample.calls - previous.calls
      usd += sample.usd - previous.usd
    } else {
      calls += sample.calls
      usd += sample.usd
    }
    previous = sample
  }
  return { calls, usd: Math.round(usd * 10_000) / 10_000, complete, pricing }
}
