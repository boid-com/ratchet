/**
 * One project's live state, normalised (ARCHITECTURE §12): entities by key in reactive maps, singletons as
 * plain state. A snapshot replaces, deltas patch. Every value is checked against its schema; a delta that
 * does not follow the last revision, or that cannot be read, is refused so the owner asks for a fresh
 * snapshot instead of keeping a silently wrong store.
 */
import {
  type Activity,
  ActivitySchema,
  type Alert,
  AlertSchema,
  type Change,
  type Project,
  type ProjectEntityKind,
  ProjectSchema,
  type ProjectView,
  ProjectViewSchema,
  parse,
  type Question,
  QuestionSchema,
  type RunHealth,
  RunHealthSchema,
  type RunOrder,
  RunOrderSchema,
  type RunState,
  RunStateSchema,
  type Supervisor,
  SupervisorSchema,
  type TaskSummary,
  TaskSummarySchema,
  type WaitingCommand,
  WaitingCommandSchema,
} from '@ratchet-ui/shared'
import { SvelteMap } from 'svelte/reactivity'
import type * as v from 'valibot'

export type TopicStatus = 'loading' | 'ready' | 'error' | 'gone'

/** What applying a delta did. */
export type DeltaResult = 'applied' | 'duplicate' | 'gap' | 'invalid'

const SCHEMAS: { [K in ProjectEntityKind]: v.GenericSchema } = {
  project: ProjectSchema,
  supervisor: SupervisorSchema,
  runState: RunStateSchema,
  task: TaskSummarySchema,
  question: QuestionSchema,
  activity: ActivitySchema,
  waiting: WaitingCommandSchema,
  runOrder: RunOrderSchema,
  alert: AlertSchema,
  health: RunHealthSchema,
}

/** Replace a map's contents in place, so unchanged keys keep their identity for keyed lists. */
function replaceAll<T>(map: SvelteMap<string, T>, entries: Iterable<[string, T]>): void {
  const keep = new Set<string>()
  for (const [key, value] of entries) {
    keep.add(key)
    if (map.get(key) !== value) map.set(key, value)
  }
  for (const key of [...map.keys()]) if (!keep.has(key)) map.delete(key)
}

export class ProjectStore {
  readonly id: string
  status = $state<TopicStatus>('loading')
  /** Why the topic could not be read, or why it ended. */
  problem = $state<string | null>(null)
  /** The server's error code when it refused the topic (`not_found`, `unknown_topic`, …). */
  problemCode = $state<string | null>(null)
  /** Epoch ms of the last snapshot or delta applied. */
  receivedAt = $state<number | null>(null)

  project = $state.raw<Project | null>(null)
  supervisor = $state.raw<Supervisor | null>(null)
  runState = $state.raw<RunState | null>(null)
  runOrder = $state.raw<RunOrder | null>(null)
  health = $state.raw<RunHealth | null>(null)
  readonly tasks = new SvelteMap<string, TaskSummary>()
  readonly questions = new SvelteMap<string, Question>()
  readonly activities = new SvelteMap<string, Activity>()
  readonly waiting = new SvelteMap<string, WaitingCommand>()
  readonly alerts = new SvelteMap<string, Alert>()

  /** The last revision applied; -1 before the first snapshot. Not reactive: views never need it. */
  rev = -1

  /** Open questions in the "for you" lane, oldest first (NOW-2). */
  questionsForYou = $derived(this.#openQuestions('you'))
  /** Open questions in the technical lane, oldest first. */
  technicalIssues = $derived(this.#openQuestions('operator'))

  constructor(id: string) {
    this.id = id
  }

  #openQuestions(lane: 'you' | 'operator'): Question[] {
    const out: Question[] = []
    for (const question of this.questions.values()) {
      if (question.status === 'open' && question.lane === lane) out.push(question)
    }
    return out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
  }

  /** Replace everything with a snapshot. Returns false when the snapshot cannot be read. */
  applySnapshot(rev: number, data: unknown, now = Date.now()): boolean {
    const view: ProjectView | null = parse(ProjectViewSchema, data)
    if (view === null) {
      this.status = 'error'
      this.problem = 'The server sent a project state this page cannot read.'
      return false
    }
    this.project = view.project
    this.supervisor = view.supervisor
    this.runState = view.runState
    this.runOrder = view.runOrder
    this.health = view.health
    replaceAll(
      this.tasks,
      view.tasks.map((t) => [t.id, t]),
    )
    replaceAll(
      this.questions,
      view.questions.map((q) => [q.id, q]),
    )
    replaceAll(
      this.activities,
      view.activities.map((a) => [a.id, a]),
    )
    replaceAll(
      this.waiting,
      view.waiting.map((w) => [String(w.pid), w]),
    )
    replaceAll(
      this.alerts,
      view.alerts.map((a) => [a.id, a]),
    )
    this.rev = rev
    this.status = 'ready'
    this.problem = null
    this.receivedAt = now
    return true
  }

  /** Apply one delta frame. Nothing is changed unless every change in it can be read. */
  applyDelta(rev: number, changes: Change[], now = Date.now(), from = rev - 1): DeltaResult {
    if (this.rev < 0) return 'gap'
    if (rev <= this.rev) return 'duplicate'
    // The server coalesces revisions: a delta applies to the revision it names as `from`.
    if (from !== this.rev) return 'gap'
    const checked: Change[] = []
    for (const change of changes) {
      const schema = SCHEMAS[change.entity as ProjectEntityKind]
      if (!schema) continue // an entity kind this client does not show
      if (change.op === 'upsert') {
        const value = parse(schema, change.value)
        if (value === null) return 'invalid'
        checked.push({ ...change, value })
      } else checked.push(change)
    }
    for (const change of checked) this.#apply(change)
    this.rev = rev
    this.receivedAt = now
    return 'applied'
  }

  #apply(change: Change): void {
    const value = change.op === 'upsert' ? change.value : null
    switch (change.entity as ProjectEntityKind) {
      case 'project':
        if (value) this.project = value as Project
        break
      case 'supervisor':
        if (value) this.supervisor = value as Supervisor
        break
      case 'runState':
        if (value) this.runState = value as RunState
        break
      case 'runOrder':
        this.runOrder = (value as RunOrder | null) ?? { entries: [] }
        break
      case 'health':
        this.health = value as RunHealth | null
        break
      case 'task':
        this.#patch(this.tasks, change.id, value as TaskSummary | null)
        break
      case 'question':
        this.#patch(this.questions, change.id, value as Question | null)
        break
      case 'activity':
        this.#patch(this.activities, change.id, value as Activity | null)
        break
      case 'waiting':
        this.#patch(this.waiting, change.id, value as WaitingCommand | null)
        break
      case 'alert':
        this.#patch(this.alerts, change.id, value as Alert | null)
        break
    }
  }

  #patch<T>(map: SvelteMap<string, T>, id: string, value: T | null): void {
    if (value === null) map.delete(id)
    else map.set(id, value)
  }

  /** The topic ended (the project was removed). */
  end(reason: string): void {
    this.status = 'gone'
    this.problem = reason
  }

  fail(message: string, code: string | null = null): void {
    this.status = 'error'
    this.problem = message
    this.problemCode = code
  }
}
