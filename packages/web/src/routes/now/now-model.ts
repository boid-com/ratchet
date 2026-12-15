/**
 * What the Now page says, computed from the project's live state. Pure functions over entities, so each
 * statement is tested on its own (PRODUCT NOW-1, NOW-5, NOW-8, NOW-9).
 */
import type { Activity, AgentEvent, Question, RunOrderEntry, RunState, TaskSummary } from '@ratchet-ui/shared'

/** Tasks that count as finished work: kept by Ratchet (`accepted`), merged, or already satisfied. */
const FINISHED = new Set(['accepted', 'merged', 'satisfied'])
/** Tasks that will not be worked on again. */
const CLOSED = new Set(['accepted', 'merged', 'satisfied', 'superseded', 'rejected'])

export function isFinished(task: TaskSummary): boolean {
  return FINISHED.has(task.status)
}

/** The latest finished work, newest first (NOW-1 "what can be used now"). */
export function latestFinished(tasks: Iterable<TaskSummary>, limit = 1): TaskSummary[] {
  const finished = [...tasks].filter((t) => t.accepted !== null && isFinished(t))
  finished.sort((a, b) => String(b.accepted?.at ?? '').localeCompare(String(a.accepted?.at ?? '')))
  return finished.slice(0, limit)
}

/** Tasks being built now: a try is running (NOW-1 "what is being built"). */
export function beingBuilt(tasks: Iterable<TaskSummary>): TaskSummary[] {
  return [...tasks]
    .filter((t) => t.running !== null || t.status === 'running')
    .sort((a, b) => String(a.running?.startedAt ?? '').localeCompare(String(b.running?.startedAt ?? '')))
}

/** Activity kinds that run an agent (a lane shows its conversation). */
export const AGENT_KINDS = new Set([
  'worker',
  'verify',
  'coach',
  'plan',
  'split',
  'sizing',
  'audit',
  'manager',
  'canary',
])

/** Order of lanes on the board: workers first, then reviewers and coaches, then the rest by start. */
export function laneOrder(activities: Iterable<Activity>): Activity[] {
  const rank = (a: Activity) => (a.kind === 'worker' ? 0 : a.kind === 'verify' || a.kind === 'coach' ? 1 : 2)
  return [...activities].sort(
    (a, b) => rank(a) - rank(b) || String(a.startedAt).localeCompare(String(b.startedAt)) || a.id.localeCompare(b.id),
  )
}

/** The queue and the progress breakdown must agree while live records catch up.
 * An old position alone cannot make held, blocked or started work eligible. */
function queuedPositions(order: readonly RunOrderEntry[]): Map<string, number> {
  const positions = new Map<string, number>()
  for (const entry of order) {
    if (entry.position !== null && entry.waitsFor === null) positions.set(entry.taskId, entry.position)
  }
  return positions
}

function canStart(task: TaskSummary): boolean {
  return task.status === 'ready' && !task.held && task.running === null
}

export function nextTasks(order: readonly RunOrderEntry[], tasks: ReadonlyMap<string, TaskSummary>): TaskSummary[] {
  const ranked: { task: TaskSummary; position: number }[] = []
  for (const [id, position] of queuedPositions(order)) {
    const task = tasks.get(id)
    if (task && canStart(task)) ranked.push({ task, position })
  }
  return ranked.sort((a, b) => a.position - b.position).map(({ task }) => task)
}

export interface Struggling {
  task: TaskSummary
  /** Why it is listed: repeated tries, reviewer-added checks, or both. */
  tries: number
  checks: number
}

/**
 * Tasks not going well (NOW-9): open tasks on their third or later try, or with three or more
 * reviewer-added checks. Most tries first.
 */
export function notGoingWell(tasks: Iterable<TaskSummary>): Struggling[] {
  return [...tasks]
    .filter((t) => !CLOSED.has(t.status) && (t.tries >= 3 || t.reviewerChecks >= 3))
    .map((task) => ({ task, tries: task.tries, checks: task.reviewerChecks }))
    .sort((a, b) => b.tries - a.tries || b.checks - a.checks || a.task.id.localeCompare(b.task.id))
}

export interface ProgressGroup {
  /** A requirement id, an element, or null for work mapped to nothing. */
  key: string | null
  finished: TaskSummary[]
  building: TaskSummary[]
  next: TaskSummary[]
  /** Open tasks that are neither running nor next in line (blocked, failed, proposed, waiting). */
  waiting: number
}

/** The groups a task counts under (see `progressGroups`). */
function progressKeys(task: TaskSummary): (string | null)[] {
  if (task.mappedTo != null) return task.mappedTo.length > 0 ? task.mappedTo : [null]
  if (task.requirements.length > 0) return task.requirements
  return [task.element || null]
}

/**
 * Progress by requirement (NOW-8, RULINGS 17): a task counts under each requirement Ratchet's own trace maps
 * it to (`mappedTo`, from the server); a task it maps to none is "not mapped" (key null), shown, never hidden.
 * Without a trace (no approved plan, no mission requirements), a task counts under each requirement it names,
 * else under its element. Withdrawn and rejected tasks are left out, as Ratchet's own report does.
 */
export function progressGroups(tasks: Iterable<TaskSummary>, order: RunOrderEntry[]): ProgressGroup[] {
  const position = queuedPositions(order)
  const groups = new Map<string | null, ProgressGroup>()
  const group = (key: string | null) => {
    let found = groups.get(key)
    if (!found) {
      found = { key, finished: [], building: [], next: [], waiting: 0 }
      groups.set(key, found)
    }
    return found
  }
  for (const task of tasks) {
    if (task.status === 'superseded' || task.status === 'rejected') continue
    for (const key of progressKeys(task)) {
      const g = group(key)
      if (isFinished(task)) g.finished.push(task)
      else if (task.running !== null || task.status === 'running') g.building.push(task)
      else if (canStart(task) && position.has(task.id)) g.next.push(task)
      else g.waiting++
    }
  }
  const byAccepted = (a: TaskSummary, b: TaskSummary) =>
    String(b.accepted?.at ?? '').localeCompare(String(a.accepted?.at ?? ''))
  for (const g of groups.values()) {
    g.finished.sort(byAccepted)
    g.next.sort((a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0))
  }
  return [...groups.values()].sort((a, b) => {
    if (a.key === null) return 1
    if (b.key === null) return -1
    return a.key.localeCompare(b.key, undefined, { numeric: true })
  })
}

/** Open questions in a lane plus questions resolved recently, so a card can say who handled it (NOW-3). */
export function questionCards(
  questions: Iterable<Question>,
  lane: 'you' | 'operator',
  now: number,
  keepResolvedMs = 15 * 60_000,
): Question[] {
  return [...questions]
    .filter((q) => {
      if (q.lane !== lane) return false
      if (q.status === 'open') return true
      const resolved = q.resolvedAt ? Date.parse(q.resolvedAt) : Number.NaN
      return Number.isFinite(resolved) && now - resolved < keepResolvedMs
    })
    .sort((a, b) => {
      // Open first, then open but past (its stop ended: ruling 39), then those handled a while ago.
      const rank = (q: Question) => (q.status !== 'open' ? 2 : q.causeEnded ? 1 : 0)
      if (rank(a) !== rank(b)) return rank(a) - rank(b)
      return String(a.createdAt).localeCompare(String(b.createdAt))
    })
}

/** Ready tasks that cannot start now, with what each waits for (NOW-5 "nothing is eligible"). */
export function waitingTasks(order: RunOrderEntry[]): RunOrderEntry[] {
  return order.filter((e) => e.position === null && e.waitsFor !== null)
}

/** Whether the board should state an idle reason (NOW-5): the server sets one after 60 s without a worker. */
export function idleReasonOf(run: RunState | null): RunState['idleReason'] {
  return run?.idleReason ?? null
}

/**
 * A question's recommendation without the hints the card's own buttons replace. Ratchet writes its advice first
 * and then how to answer from a terminal ("ratchet decide <id> … --retry …"); on the card Answer does that, so
 * a sentence that only says how to answer is left out. Every other step stays, whatever command it names: a
 * card that dropped "run ratchet restore" and kept "run ratchet trust" taught half a remedy, the unchecked half
 * (lane F, on lane Q's s1-halt-state-edited). Text that is nothing but a hint stays as it is.
 */
export function plainAdvice(text: string): string {
  const advice = sentencesOf(text)
    .filter((sentence) => !onlyHowToAnswer(sentence) && !POINTS_AT_CONTEXT.test(sentence))
    .join(' ')
  return advice === '' ? text.trim() : advice
}

/** `ratchet decide`: what the card's Answer buttons run. */
const ANSWER_COMMAND = /\bratchet\s+decide\b/
/** Another Ratchet command named as one (quoted, or after "run"): a step the card's buttons do not take. */
const OTHER_COMMAND = /(?:["“`']|\brun\s+)ratchet\s+(?!decide\b)[a-z]/i

/** A sentence that tells a terminal user how to answer, and names no other step. */
function onlyHowToAnswer(sentence: string): boolean {
  return ANSWER_COMMAND.test(sentence) && !OTHER_COMMAND.test(sentence)
}

/**
 * Ratchet's escalations point at their own `context` field ("Read the output in the context."), which this
 * interface does not show: such a sentence cannot be followed here (seen on the live run's E0045).
 */
const POINTS_AT_CONTEXT = /\b(?:in|from) the context\b/i

const sentencesOf = (text: string) => text.trim().split(/(?<=[.!?])\s+/)

/** A summary without the sentences a reader of this page cannot act on; empty when none is left. */
export function readableSummary(text: string): string {
  return sentencesOf(text)
    .filter((sentence) => !POINTS_AT_CONTEXT.test(sentence))
    .join(' ')
}

/** Full commit hashes shortened to the seven characters people use. */
export function shortHashes(text: string): string {
  return text.replace(/\b([0-9a-f]{7})[0-9a-f]{33}\b/g, '$1')
}

export interface LaneStep {
  readonly id: string
  readonly text: string
  readonly failed: boolean
}

/** The first line of a text, at most `max` characters. */
function firstLine(text: string, max = 160): string {
  const line = text.trim().split('\n', 1)[0] ?? ''
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/**
 * The last few things an agent did, newest last (NOW-4, UX §5.2 "the last three live steps"): its tool
 * calls as one line each, what it said, and a tool that failed. Usage, reasoning and bookkeeping are left
 * out; they are in the full transcript.
 */
export function lastSteps(events: readonly AgentEvent[], count = 3): LaneStep[] {
  const steps: LaneStep[] = []
  for (const event of events) {
    if (event.kind === 'tool.call') {
      steps.push({ id: event.id, text: `→ ${event.name}  ${firstLine(event.summary)}`.trimEnd(), failed: false })
    } else if (event.kind === 'message' && event.role === 'assistant' && event.text.trim() !== '') {
      steps.push({ id: event.id, text: `“${firstLine(event.text)}”`, failed: false })
    } else if (event.kind === 'tool.result' && event.isError && !event.lost) {
      steps.push({ id: event.id, text: `✗ ${event.name ?? 'the tool'} failed`, failed: true })
    }
  }
  return steps.slice(-count)
}

/** A summary without a first sentence that only repeats the card's label ("A product question for you."). */
export function withoutLabel(summary: string, label: string): string {
  const text = summary.trim()
  const lead = `${label}.`
  if (!text.toLowerCase().startsWith(lead.toLowerCase())) return text
  const rest = text.slice(lead.length).trim()
  return rest === '' ? text : rest
}

/**
 * A Ratchet release as people name it: a commit in it (`…/ratchet-releases/da327fb7…/ratchet`) reads
 * "release da327fb"; anything else is shown as it is.
 */
export function releaseName(release: string): string {
  const commit =
    /(?:^|[^0-9a-f])([0-9a-f]{40})(?:[^0-9a-f]|$)/.exec(release)?.[1] ?? /^[0-9a-f]{7,39}$/.exec(release)?.[0]
  return commit === undefined ? release : `release ${commit.slice(0, 7)}`
}
