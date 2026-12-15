/**
 * Facts the journal holds and the records do not (research 01 §6.2), kept up to date event by event:
 * when each try started and on which runner, its run time and tool calls, the cycles, who resolved each
 * question, and which messages were written to a running worker's inbox.
 */
import type { JournalEvent } from '@ratchet-ui/shared'
import { isSupervisorHalt } from '../../history/summary.ts'
import { noteLiveTold } from '../../ratchet/read/inbox.ts'
import { HEALTH_EVENT_TYPES } from './health.ts'

export interface TryStart {
  runner: string | null
  at: string
}

export interface TryEnd {
  ms: number
  toolCalls: number
  outputTokens: number
}

export interface Cycle {
  tick: number
  startedAt: string
  endedAt: string | null
  /** `idle`, `end`, `skipped`, `stopped` or `error`; null while the cycle runs. */
  ending: string | null
}

export interface JournalFacts {
  starts: Map<string, TryStart>
  /** When the last worker try ended (a worker ran until then). */
  lastWorkerEnd: string | null
  /** Events health is computed from, over the whole retained journal (`health.ts` HEALTH_EVENT_TYPES). */
  healthEvents: JournalEvent[]
  /** Batched-suite runs that took accepted work back out. */
  takenBack: { n: number; at: string; reverted: string[] }[]
  ends: Map<string, TryEnd>
  /** Question id → who resolved it (`human` for a `ratchet decide`, else the actor Ratchet recorded) and when. */
  resolvedBy: Map<string, { actor: string; at: string }>
  lastCycle: Cycle | null
  /** Per role, the latest invocation Ratchet did not start for lack of frontier budget (`budget.block`). */
  budgetBlocks: Map<string, { at: string; day: string | null; runner: string | null }>
  /** Per task, the latest run of its entry command on integration (`task.entry`). */
  entryChecks: Map<string, EntryCheck>
  /** Per task, the guidance ids `task tell` wrote to the inbox of a worker running it (`task.told`, `live`). */
  liveTold: Map<string, Set<string>>
  /** The reason of the latest `halt`, to tell what stopped a try killed by a halt. */
  lastHalt: string | null
  /** Tries killed by a halt the supervisor gave itself (`crash-loop`, `integrity: …`), by `tryKey`. */
  supervisorHalts: Set<string>
  /** RS-1 S1: the halt that stands, as the journal tells it; null when the last one ended (`unhalt`). */
  halt: HaltFacts | null
  /** RS-1 S10: the last notification that went out. */
  lastNotify: NotifyFact | null
  /** RS-1: the last `unhalt`, which ends the halt a question was opened for (ruling 39). */
  lastUnhalt: { seq: number; at: string } | null
  /** RS-1 S2: when something last moved (a try started or ended, work integrated: Ratchet's `MOVED`). */
  lastMoved: string | null
  /** RS-1 S2: the last `run.stalled` since anything moved (FL-17, only with `notify.stallMinutes` above 0). */
  stalled: {
    seq: number
    at: string
    since: string | null
    ready: number | null
    holds: string[]
    times: number
  } | null
  /** RS-1 S3: the refused plans in a row (`plan.refused`), oldest first; empty once a plan admits work. */
  refusedPlans: RefusedPlan[]
  /**
   * RS-1 S7, held form: the last failing batched run whose cause is work no task made that it could not take out
   * (`batch.result { reason: "no-task" | "foreign", foreign }`, nothing reverted, nothing set aside), under
   * `project.regression.onForeign: "hold"`; null once a run passes.
   */
  foreignHeld: {
    seq: number
    at: string
    commits: { commit: string; author: string | null; subject: string | null }[]
  } | null
  /** RS-1 S7: moves of the branch `ratchet trust` took in unchecked (`integration.accepted { by: "trust" }`, F15.2). */
  trusted: { seq: number; at: string; commits: string[] }[]
  /** RS-1 S7: work no task made, kept aside on its branch, oldest first. */
  setAside: SetAsideWork[]
  /** RS-1 S8: work integrated since the full suite last passed (`integrate.result` after a passing batch). */
  sinceGreen: { seq: number; at: string; taskId: string; commit: string | null }[]
  /** RS-1 S6: per task, the tries a cycle found crashed and recovered (`recover.crash`). */
  crashes: Map<string, { times: number; lastAt: string }>
  /** RS-1 S4: the planner's claim that the goal is met (`plan.claim`, FL-12); null once a plan admits work. */
  goalClaim: GoalClaim | null
  firstSeq: number | null
  /** The time of the first retained event: where "all time" starts (`metrics.mjs`). */
  firstAt: string | null
  lastSeq: number
}

/**
 * RS-1 S1: the halt that stands, as the journal tells it (from its `halt` to the `unhalt` that ends it): when it
 * began, its reason, the outside change behind it, how often Ratchet said it again (`halt.reported`, FL-17) and how
 * many cycles it skipped (all that release da327fb writes while halted: `tick.skipped { reason: "halt" }`).
 */
export interface HaltFacts {
  seq: number
  at: string
  reason: string | null
  /** The cycles before it ended in internal errors (a `crash-loop` halt that is Ratchet's own failure). */
  afterErrors: boolean
  violation: {
    seq: number
    at: string
    paths: string[]
    /** Each changed file or branch; for a branch, where it points (`actual`, null when it is gone) and where Ratchet left it. */
    violations: { path: string; reason: string; actual: string | null; expected: string | null }[]
    step: string | null
  } | null
  reported: { times: number; lastAt: string | null }
  skipped: number
}

/** RS-1 S3: one refused plan of a run of them (`plan.refused { n, count, roots, dependents }`, FLOW.md F16). */
export interface RefusedPlan {
  seq: number
  at: string
  n: number | null
  count: number
  roots: string[]
  dependents: number
}

/** RS-1 S4: `plan.claim { n, decision, gaps, handback, audit }`; `firstAt` is the first claim of the run of them. */
export interface GoalClaim {
  seq: number
  at: string
  firstAt: string
  n: number | null
  decision: string | null
  gaps: string[]
  handback: number
  audit: number | null
}

/**
 * RS-1 S7: work no task made, kept on a branch `ratchet/foreign/<stamp>` that Ratchet never deletes: taken out
 * of a failing batched suite (`batch.result { reason: "foreign", setAside }`, FLOW.md F17.5) or kept when the
 * integration branch was put back (`integration.restored { kept }`, F17.1). `adoptedAt`: brought back in with
 * `ratchet integration adopt` (`human.action { action: "integration.adopt", commit }`).
 */
export interface SetAsideWork {
  seq: number
  at: string
  ref: string
  commit: string
  subject: string | null
  author: string | null
  /** `suite`: taken out of a failing suite; `restored`: kept when the branch was put back. */
  how: 'suite' | 'restored'
  adoptedAt: string | null
  /** When a person recorded that it is not wanted (`integration.discarded`, FL-20). */
  discardedAt: string | null
}

/** RS-1 S10: a notification that went out (`notify { event, state }`, journaled only when `notify.cmd` ran). */
export interface NotifyFact {
  at: string
  event: string
  state: string
}

export const tryKey = (taskId: string, n: number) => `${taskId}#${n}`

/** A task's entry command as Ratchet last ran it on an integration commit (`tick.mjs` entryState). */
export interface EntryCheck {
  commit: string | null
  /** `pass`, `fail` or `undetermined`. */
  state: string | null
  detail: string | null
}

export function emptyFacts(): JournalFacts {
  return {
    starts: new Map(),
    lastWorkerEnd: null,
    healthEvents: [],
    takenBack: [],
    ends: new Map(),
    resolvedBy: new Map(),
    lastCycle: null,
    budgetBlocks: new Map(),
    entryChecks: new Map(),
    liveTold: new Map(),
    lastHalt: null,
    supervisorHalts: new Set(),
    halt: null,
    lastNotify: null,
    lastUnhalt: null,
    lastMoved: null,
    stalled: null,
    refusedPlans: [],
    setAside: [],
    foreignHeld: null,
    trusted: [],
    sinceGreen: [],
    crashes: new Map(),
    goalClaim: null,
    firstSeq: null,
    firstAt: null,
    lastSeq: 0,
  }
}

const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
const str = (value: unknown) => (typeof value === 'string' ? value : null)

/**
 * Forget what came before the oldest event Ratchet still keeps: its `metrics` count "all time" over the
 * retained journal, and after a rotation so does health here.
 */
export function forgetBefore(facts: JournalFacts, first: { seq: number; ts: string }): void {
  if (facts.firstSeq !== null && first.seq <= facts.firstSeq) return
  facts.healthEvents = facts.healthEvents.filter((event) => event.seq >= first.seq)
  facts.sinceGreen = facts.sinceGreen.filter((entry) => entry.seq >= first.seq)
  facts.firstSeq = first.seq
  facts.firstAt = first.ts
}

/**
 * An `integrity.violation` as one shape: its paths, and each violation as a path and a reason (Ratchet writes
 * `{ path, reason }` for a file and, from some commands, `{ ref, expected, actual }` for a branch).
 */
function violationOf(event: JournalEvent): NonNullable<HaltFacts['violation']> {
  const paths = Array.isArray(event.paths) ? event.paths.filter((path): path is string => typeof path === 'string') : []
  const violations = (Array.isArray(event.violations) ? event.violations : []).flatMap((item) => {
    if (item === null || typeof item !== 'object') return []
    const entry = item as Record<string, unknown>
    const path = str(entry.path) ?? str(entry.ref)
    if (path === null) return []
    // The cycle's own check writes a branch's move into the reason: `is <actual|missing>, expected <expected>`.
    const moved = /^is (\S+), expected (\S+)$/.exec(str(entry.reason) ?? '')
    const commit = (value: string | null | undefined) =>
      value === undefined || value === null || !/^[0-9a-f]{7,64}$/.test(value) ? null : value
    const actual = commit(str(entry.actual) ?? moved?.[1])
    const expected = commit(str(entry.expected) ?? moved?.[2])
    const reason =
      str(entry.reason) ??
      (str(entry.actual) !== null || str(entry.expected) !== null
        ? `is ${str(entry.actual) ?? 'missing'}, expected ${str(entry.expected) ?? 'none'}`
        : 'changed')
    return [{ path, reason, actual, expected }]
  })
  return { seq: event.seq, at: event.ts, paths, violations, step: str(event.step) }
}

/**
 * The full suite passed on `tip` (a passing batched run): the work integrated up to that commit is covered. When
 * the tip is no task's integration (a sync, a revert), what came before the run's result is taken as covered.
 */
function passedOn(facts: JournalFacts, tip: string | null): void {
  const at = tip === null ? -1 : facts.sinceGreen.findIndex((entry) => entry.commit === tip)
  facts.sinceGreen = at === -1 ? [] : facts.sinceGreen.slice(at + 1)
}

/** A failing batched run's work no task made that it left in place (none when it took it out or set it aside). */
function foreignHeldOf(event: JournalEvent): JournalFacts['foreignHeld'] {
  const reason = str(event.reason)
  const setAside = Array.isArray(event.setAside) && event.setAside.length > 0
  if ((reason !== 'no-task' && reason !== 'foreign') || setAside || !Array.isArray(event.foreign)) return null
  const commits = event.foreign.flatMap((item) => {
    const entry = item !== null && typeof item === 'object' ? (item as Record<string, unknown>) : {}
    const commit = str(entry.commit)
    return commit === null ? [] : [{ commit, author: str(entry.author), subject: str(entry.subject) }]
  })
  return commits.length === 0 ? null : { seq: event.seq, at: event.ts, commits }
}

/** The results of `integration adopt` that bring the commit in (`cli.mjs` cmdIntegrationAdopt, FL-20's settlement). */
const ADOPTED: ReadonlySet<string> = new Set(['advanced', 'up-to-date'])

/** Fold one event into the facts. Events arrive in `seq` order. */
export function applyEvent(facts: JournalFacts, event: JournalEvent): void {
  facts.firstSeq ??= event.seq
  facts.firstAt ??= event.ts
  facts.lastSeq = event.seq
  const taskId = str(event.taskId)
  const attempt = typeof event.attempt === 'number' ? event.attempt : null
  if (HEALTH_EVENT_TYPES.has(event.type)) facts.healthEvents.push(event)
  switch (event.type) {
    case 'batch.result':
      if (Array.isArray(event.reverted) && event.reverted.length > 0 && typeof event.n === 'number') {
        facts.takenBack.push({
          n: event.n,
          at: event.ts,
          reverted: event.reverted.filter((id): id is string => typeof id === 'string'),
        })
      }
      for (const item of Array.isArray(event.setAside) ? event.setAside : []) {
        const entry = item !== null && typeof item === 'object' ? (item as Record<string, unknown>) : {}
        const ref = str(entry.ref)
        const commit = str(entry.commit)
        if (ref === null || commit === null) continue
        facts.setAside.push({
          seq: event.seq,
          at: event.ts,
          ref,
          commit,
          subject: str(entry.subject),
          author: str(entry.author),
          how: 'suite',
          adoptedAt: null,
          discardedAt: null,
        })
      }
      if (event.result === 'pass') {
        passedOn(facts, str(event.tip))
        facts.foreignHeld = null
      }
      if (event.result === 'fail') facts.foreignHeld = foreignHeldOf(event)
      break
    case 'integration.accepted':
      if (event.by === 'trust' && Array.isArray(event.commits)) {
        const commits = event.commits.filter((commit): commit is string => typeof commit === 'string')
        if (commits.length > 0) facts.trusted.push({ seq: event.seq, at: event.ts, commits })
      }
      break
    case 'integration.restored': {
      const kept = str(event.kept)
      const from = str(event.from)
      if (kept !== null && from !== null) {
        facts.setAside.push({
          seq: event.seq,
          at: event.ts,
          ref: kept,
          commit: from,
          subject: null,
          author: null,
          how: 'restored',
          adoptedAt: null,
          discardedAt: null,
        })
      }
      break
    }
    case 'integrate.result':
      facts.lastMoved = event.ts
      facts.stalled = null
      if (taskId !== null) facts.sinceGreen.push({ seq: event.seq, at: event.ts, taskId, commit: str(event.to) })
      break
    case 'integration.discarded':
      // FL-20: a person's "not wanted", for that branch alone (a commit kept twice is on two branches).
      for (const work of facts.setAside) if (work.ref === event.ref) work.discardedAt ??= event.ts
      break
    case 'run.stalled':
      facts.stalled = {
        seq: event.seq,
        at: event.ts,
        since: str(event.since),
        ready: typeof event.ready === 'number' ? event.ready : null,
        holds: Array.isArray(event.holds) ? event.holds.filter((kind): kind is string => typeof kind === 'string') : [],
        times: (facts.stalled?.times ?? 0) + 1,
      }
      break
    case 'plan.refused': {
      const count = num(event.count)
      const last = facts.refusedPlans.at(-1)
      // The count starts again after a plan that admits work, an answer or a resume: a new run of refusals.
      if (count <= 1 || (last !== undefined && count <= last.count)) facts.refusedPlans = []
      facts.refusedPlans.push({
        seq: event.seq,
        at: event.ts,
        n: typeof event.n === 'number' ? event.n : null,
        count,
        roots: Array.isArray(event.roots) ? event.roots.filter((id): id is string => typeof id === 'string') : [],
        dependents: num(event.dependents),
      })
      break
    }
    case 'plan.result':
      if (num(event.admitted) > 0) {
        facts.refusedPlans = []
        facts.goalClaim = null
      }
      break
    case 'plan.claim':
      facts.goalClaim = {
        seq: event.seq,
        at: event.ts,
        firstAt: facts.goalClaim?.firstAt ?? event.ts,
        n: typeof event.n === 'number' ? event.n : null,
        decision: str(event.decision),
        gaps: Array.isArray(event.gaps) ? event.gaps.filter((id): id is string => typeof id === 'string') : [],
        handback: num(event.handback),
        audit: typeof event.audit === 'number' ? event.audit : null,
      }
      break
    case 'recover.crash':
      if (taskId !== null) {
        const seen = facts.crashes.get(taskId)
        facts.crashes.set(taskId, { times: (seen?.times ?? 0) + 1, lastAt: event.ts })
      }
      break
    case 'attempt.start':
      facts.lastMoved = event.ts
      facts.stalled = null
      if (taskId !== null && attempt !== null)
        facts.starts.set(tryKey(taskId, attempt), { runner: str(event.runner), at: event.ts })
      break
    case 'halt':
      facts.lastHalt = str(event.reason)
      // A second `halt` while one stands (a person's `ratchet halt` on a halted run) does not start a new one.
      facts.halt ??= {
        seq: event.seq,
        at: event.ts,
        reason: str(event.reason),
        afterErrors: facts.lastCycle?.ending === 'error',
        violation: null,
        reported: { times: 0, lastAt: null },
        skipped: 0,
      }
      break
    case 'integrity.violation':
      if (facts.halt !== null && facts.halt.violation === null) facts.halt.violation = violationOf(event)
      break
    case 'unhalt':
      facts.halt = null
      facts.lastUnhalt = { seq: event.seq, at: event.ts }
      break
    case 'notify':
      if (typeof event.event === 'string')
        facts.lastNotify = { at: event.ts, event: event.event, state: str(event.state) ?? 'unknown' }
      break
    case 'attempt.end':
      facts.lastMoved = event.ts
      facts.stalled = null
      if (taskId !== null && attempt !== null) {
        const key = tryKey(taskId, attempt)
        if (event.killReason === 'halt' && isSupervisorHalt(facts.lastHalt)) facts.supervisorHalts.add(key)
        const seen = facts.ends.get(key) ?? { ms: 0, toolCalls: 0, outputTokens: 0 }
        if (typeof event.ms === 'number' && event.ms > 0) facts.lastWorkerEnd = event.ts
        // A late verification journals a second attempt.end for the same try: its numbers add up.
        facts.ends.set(key, {
          ms: seen.ms + num(event.ms),
          toolCalls: seen.toolCalls + num(event.toolCalls),
          outputTokens: seen.outputTokens + num(event.outputTokens),
        })
      }
      break
    case 'task.entry':
      if (taskId !== null) {
        facts.entryChecks.set(taskId, { commit: str(event.commit), state: str(event.state), detail: str(event.detail) })
      }
      break
    case 'task.told':
      noteLiveTold(facts.liveTold, event)
      break
    case 'budget.block': {
      const role = str(event.role)
      if (role !== null) facts.budgetBlocks.set(role, { at: event.ts, day: str(event.day), runner: str(event.runner) })
      break
    }
    case 'tick.start':
      facts.lastCycle = { tick: num(event.tick), startedAt: event.ts, endedAt: null, ending: null }
      break
    case 'tick.idle':
    case 'tick.end':
    case 'tick.skipped':
    case 'tick.stopped':
    case 'tick.error': {
      if (event.type === 'tick.skipped' && event.reason === 'halt' && facts.halt !== null) facts.halt.skipped += 1
      const tick = typeof event.tick === 'number' ? event.tick : (facts.lastCycle?.tick ?? 0)
      const startedAt = facts.lastCycle?.tick === tick ? facts.lastCycle.startedAt : event.ts
      facts.lastCycle = { tick, startedAt, endedAt: event.ts, ending: event.type.slice('tick.'.length) }
      break
    }
    // FL-17a: a halted run's timer still fires, but once a period it journals `halt.reported` instead of a
    // cycle line. That was a cycle that started and skipped: the schedule is alive.
    case 'halt.reported':
      facts.lastCycle = { tick: facts.lastCycle?.tick ?? 0, startedAt: event.ts, endedAt: event.ts, ending: 'skipped' }
      // A journal that begins inside a halt (rotated) still knows when the halt began: the line says.
      facts.halt ??= {
        seq: event.seq,
        at: str(event.since) ?? event.ts,
        reason: str(event.reason),
        afterErrors: false,
        violation: null,
        reported: { times: 0, lastAt: null },
        skipped: 0,
      }
      facts.halt.reported = { times: facts.halt.reported.times + 1, lastAt: event.ts }
      break
    case 'human.action':
      if (event.action === 'decide' && typeof event.id === 'string') {
        facts.resolvedBy.set(event.id, { actor: str(event.by) ?? 'human', at: event.ts })
      }
      if (event.action === 'resume') facts.refusedPlans = []
      // Brought in: an adopt that advanced the branch or found it already there (any other result leaves the
      // branch unchanged, and the work still waits), or, with FL-20, a task given the commit's test files.
      if (
        (event.action === 'integration.adopt' && ADOPTED.has(str(event.result) ?? '')) ||
        (event.action === 'task.contract' && typeof event.commit === 'string')
      ) {
        for (const work of facts.setAside) if (work.commit === event.commit) work.adoptedAt ??= event.ts
      }
      break
    case 'escalation.resolved':
      if (typeof event.id === 'string' && !facts.resolvedBy.has(event.id)) {
        // Resolved with no decide yet: the supervisor itself, unless a decide event follows.
        facts.resolvedBy.set(event.id, { actor: 'supervisor', at: event.ts })
      }
      break
  }
}
