/**
 * The in-memory model of one project (ARCHITECTURE §4.3). A cache of what is on disk: it can be rebuilt at
 * any time and holds nothing that is not on disk or derived from it.
 *
 * Every accepted change increments the project's revision and emits the changes `{ entity, id, op }` of the
 * `project` topic's entities. A change that matters only to a task page (an evidence file appearing for a
 * followed task) increments the revision with no project change, so task subscribers re-check.
 *
 * Re-reads are targeted: the watcher names the paths that changed; the reconcile pass re-reads the small
 * unsealed files, diffs `integrity.json` to find sealed files that changed, and polls the journal.
 */
import {
  type Alert,
  type Change,
  type DiscoveryPlan,
  type JournalEvent,
  type Project,
  type ProjectView,
  type QuestionDetail,
  type RunHealth,
  type RunState,
  SINGLETON_ID,
  type Supervisor,
  type Task,
  type TaskView,
} from '@ratchet-ui/shared'
import { createReadonlyGit, type ReadonlyGit } from '../git/readonly.ts'
import type { LiveIndex, ReadonlyFiles } from '../module.ts'
import { releaseCapabilities } from '../ratchet/capabilities.ts'
import { type RatchetLine, ratchetLineOf, ratchetOf } from '../ratchet/command-line.ts'
import { JournalTail } from '../ratchet/journal.ts'
import {
  isTransientName,
  QUESTION_ID,
  RECORD_DIRS,
  RECORD_NUMBER,
  RECORD_RESULT_FILE,
  type StateLayout,
  TASK_ID,
} from '../ratchet/paths.ts'
import { type ConfigFacts, readConfig, serializedPaths } from '../ratchet/read/config.ts'
import { type DiscoveryView, readDiscoveryPlan, readDiscoveryView } from '../ratchet/read/discovery.ts'
import { guidedInboxes, workerInboxes } from '../ratchet/read/inbox.ts'
import { ReadProblems } from '../ratchet/read/problems.ts'
import {
  type IntegrityStamp,
  listQuestionIds,
  listTaskIds,
  type ProjectRecords,
  readActivity,
  readConfigFile,
  readDiscoveryFile,
  readIntegrity,
  readLockFile,
  readProjectRecords,
  readQuestionFile,
  readRecordSummaries,
  readRequestFiles,
  readStateFile,
  readTaskFile,
  readWaitingFiles,
  unreadableQuestion,
  unreadableTask,
} from '../ratchet/read/project.ts'
import { readHalt, readPause, summarizeRecord } from '../ratchet/read/records.ts'
import { readCheckpoint, readDirective, readNotes } from '../ratchet/read/text.ts'
import { requirementTrace } from '../review/graph.ts'
import { FIRST_REVISION } from '../revisions.ts'
import { type AlertPrefs, alertsOf } from './derive/alerts.ts'
import { healthOf } from './derive/health.ts'
import { applyEvent, emptyFacts, forgetBefore, type JournalFacts, tryKey } from './derive/journal-facts.ts'
import { pricingOf } from './derive/pricing.ts'
import { decisionsOf, questionOf } from './derive/questions.ts'
import { idleReasonOf, type PlannerBudget, runOrderOf, runStateOf } from './derive/run.ts'
import { standingOf, taskHeldOf, withCauseEnded } from './derive/standing.ts'
import { activitiesOf, lockView, supervisorOf, waitingOf } from './derive/supervisor.ts'
import { attemptsOf, taskSummary } from './derive/tasks.ts'
import { diffEntities, type EntityMap, entityMap } from './diff.ts'
import type { ProcReader } from './proc.ts'
import { StateSignatures } from './signatures.ts'

export interface ProjectIndexOptions {
  project: Project
  /** The project's schedule (timer unit, interval, the Ratchet entry point it runs), when the registry knows it. */
  schedule?: Schedule
  /** Whether technical issues raise alerts too (P4); read at every revision. */
  alertPrefs?: () => AlertPrefs
  /** How long without a worker before the idle reason is stated (NOW-5: 60 s; tests use 0). */
  idleAfterMs?: number
  files: ReadonlyFiles
  layout: StateLayout
  now?: () => Date
  proc?: ProcReader
  /** How many revisions of changes are kept for resuming clients. */
  keepRevisions?: number
  /** How many journal events are kept in memory (the history store keeps them all). */
  keepEvents?: number
}

type RecordKind = keyof typeof RECORD_DIRS

/** The open question each hold asked, by hold kind (`holds.mjs` puts the kind in its context as `hold`). */
function holdQuestionsOf(questions: Iterable<QuestionDetail>): Map<string, string> {
  const out = new Map<string, string>()
  for (const question of questions) {
    const context = question.context
    if (question.status !== 'open' || context === null || typeof context !== 'object') continue
    const hold = (context as Record<string, unknown>).hold
    if (typeof hold === 'string') out.set(hold, question.id)
  }
  return out
}

/** The records of a project before its first read. */
const emptyRecords = (): ProjectRecords => ({
  config: readConfig(null),
  state: null,
  tasks: new Map(),
  questions: new Map(),
  lock: null,
  activity: null,
  waiting: [],
  requests: [],
  paused: null,
  halted: null,
  notes: [],
  decisions: { text: '', chars: 0, limit: null, inBriefs: null },
  lessons: { text: '', chars: 0, limit: null, inBriefs: null },
  discovery: null,
  records: [],
  checkpoint: null,
  integrity: null,
})
const RESULT_EVENTS: Record<string, RecordKind> = {
  'plan.result': 'plan',
  'manager.result': 'manager',
  'audit.result': 'audit',
  'canary.result': 'canary',
  'batch.result': 'batch',
}

export interface Schedule {
  unit: string | null
  intervalSec: number | null
  /** The Ratchet entry point (`…/bin/ratchet.mjs`) the schedule unit runs. */
  entry?: string | null
  /** Whether the timer is enabled (its link in `timers.target.wants`); null when there is no timer file. */
  enabled?: boolean | null
}

/** The release a schedule runs: the directory of its entry point's `bin/`, as the unit names it. */
function releaseOf(entry: string | null): string | null {
  return entry === null ? null : entry.replace(/\/bin\/ratchet\.mjs$/, '')
}

/** Ratchet's limits for a planner call, or null when the planner's runner is not a frontier one. */
function plannerBudgetOf(facts: ConfigFacts): PlannerBudget | null {
  const runner = facts.roles.planner
  if (runner === null || facts.runners[runner]?.frontier !== true) return null
  const frontier = facts.budget.frontier
  return {
    maxCalls: Math.max(0, frontier.maxCallsPerDay - frontier.reserveCalls),
    maxUsd: Math.max(0, frontier.maxUsdPerDay - frontier.reserveUsd),
    assumeUsdPerCall: frontier.assumeUsdPerCall,
  }
}

export class ProjectIndex implements LiveIndex {
  #project: Project
  /** RS-1 S7: subject and author of each commit no task made, as git tells them (null: git could not say). */
  #described = new Map<string, { subject: string | null; author: string | null } | null>()
  #git: ReadonlyGit | null = null
  readonly #files: ReadonlyFiles
  readonly #layout: StateLayout
  readonly #now: () => Date
  readonly #proc: ProcReader | undefined
  readonly #keepRevisions: number
  readonly #keepEvents: number
  readonly #tail: JournalTail
  #records: ProjectRecords
  #facts: JournalFacts = emptyFacts()
  #events: JournalEvent[] = []
  #entities: EntityMap = new Map()
  #view: ProjectView | null = null
  #rev = FIRST_REVISION
  #history: { rev: number; changes: Change[] }[] = []
  #listeners = new Set<(rev: number, changes: Change[]) => void>()
  #eventListeners = new Set<(events: JournalEvent[]) => void>()
  /** Evidence file names of followed tasks, by try number. */
  #evidence = new Map<string, Map<number, string[]>>()
  #followed = new Map<string, number>()
  /** Signatures of the files and directories the reconcile pass compares. */
  readonly #signatures: StateSignatures
  /** Files that exist but could not be read at their latest read (RULINGS 8); the project says so. */
  readonly #problems = new ReadProblems(() => this.#now())
  /** Ratchet's discovery view (element states, plan phase): what it says needs the client (RULINGS 14). */
  #discoveryView: DiscoveryView | null = null
  /** Since when work has been in line with no worker running; null when not now. */
  #workWaitingSince: string | null = null
  /** When each current alert was first seen. */
  #alertSince = new Map<string, string>()
  /** Hashes of preserved previews already checked, by file identity. */
  readonly #previews = new Map<string, string>()
  /** What a pass that failed had still to read. Its signatures are already taken, so the next pass reads it again. */
  #unapplied = new Set<string>()
  #queue: Promise<void> = Promise.resolve()
  #pending: Set<string> | 'reconcile' | null = null
  #closed = false
  #schedule: Schedule
  readonly #alertPrefs: () => AlertPrefs
  readonly #watchingSince: string
  readonly #idleAfterMs: number | undefined
  /** When a worker activity was last seen. */
  #workerSeenAt: string | null = null
  #health: { key: string; at: number; value: RunHealth } | null = null
  /** Ratchet's requirement trace, rebuilt when the plan or the configuration is read again. */
  #trace: { discovery: unknown; config: unknown; of: ReturnType<typeof requirementTrace> } | null = null
  /** Counts task re-reads, so health knows when the ledger moved. */
  #taskReads = 0
  /**
   * Running tries (`tryKey`) whose runner has given the worker a message: guided (GDN-5) from that moment,
   * where Ratchet's record says so only when it collects the run.
   */
  #guidedRunning: ReadonlySet<string> = new Set()

  private constructor(options: ProjectIndexOptions, records: ProjectRecords) {
    this.#project = options.project
    this.#files = options.files
    this.#layout = options.layout
    this.#signatures = new StateSignatures(options.files, options.layout)
    this.#now = options.now ?? (() => new Date())
    this.#proc = options.proc
    this.#keepRevisions = options.keepRevisions ?? 1000
    this.#keepEvents = options.keepEvents ?? 5000
    this.#tail = new JournalTail(options.files, options.layout.journalDir)
    this.#records = records
    this.#schedule = options.schedule ?? { unit: null, intervalSec: null }
    this.#alertPrefs = options.alertPrefs ?? (() => ({ technical: false }))
    this.#watchingSince = this.#now().toISOString()
    this.#idleAfterMs = options.idleAfterMs
  }

  /** Build the model from disk: every record and the whole retained journal. */
  static async open(options: ProjectIndexOptions): Promise<ProjectIndex> {
    const index = new ProjectIndex(options, emptyRecords())
    // Signatures first: a file that changes while it is read is read again at the first reconcile pass.
    await index.#signatures.changed()
    index.#records = await readProjectRecords(options.files, options.layout, index.#problems.guard)
    await index.#readDiscoveryView()
    await index.#pollJournal()
    await index.#refreshGuided()
    await index.#describeForeign()
    index.#publish()
    return index
  }

  get rev(): number {
    return this.#rev
  }

  get project(): Project {
    return this.#project
  }

  /** The registry renamed the project or changed its mode: a new revision carries it. */
  setProject(project: Project): void {
    this.#project = project
    this.#publish()
  }

  /** The registry read the project's schedule unit again and it changed. */
  setSchedule(schedule: Schedule): void {
    this.#schedule = schedule
    this.#publish()
  }

  get records(): Readonly<ProjectRecords> {
    return this.#records
  }

  get facts(): Readonly<JournalFacts> {
    return this.#facts
  }

  view(): ProjectView {
    if (this.#view === null) throw new Error('the index is not built')
    return this.#view
  }

  task(id: string): TaskView | null {
    const task = this.#records.tasks.get(id)
    if (task === undefined) return null
    const questions: QuestionDetail[] = [...this.#records.questions.values()].filter(
      (question) => question.taskId === id,
    )
    return {
      task,
      attempts: attemptsOf(
        task,
        this.#facts,
        this.view().activities,
        this.#evidence.get(id) ?? new Map(),
        this.#guidedRunning,
      ),
      questions,
    }
  }

  changesSince(rev: number): Change[] | null {
    if (rev === this.#rev) return []
    if (rev > this.#rev) return null
    const first = this.#history[0]
    if (first === undefined || rev < first.rev - 1) return null
    return this.#history.filter((entry) => entry.rev > rev).flatMap((entry) => entry.changes)
  }

  subscribe(listener: (rev: number, changes: Change[]) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Journal events with `seq > after`, oldest first, at most `limit`; and the lowest `seq` still held. */
  events(
    after: number,
    limit: number,
    type?: string,
    taskId?: string,
  ): { events: JournalEvent[]; firstSeq: number | null } {
    const selected: JournalEvent[] = []
    for (const event of this.#events) {
      if (event.seq <= after || (type !== undefined && event.type !== type)) continue
      if (taskId !== undefined && event.taskId !== taskId) continue
      selected.push(event)
      if (selected.length >= limit) break
    }
    return { events: selected, firstSeq: this.#events[0]?.seq ?? null }
  }

  /** The journal's last sequence number this index has read, or null before any event. */
  lastSeq(): number | null {
    return this.#events.at(-1)?.seq ?? null
  }

  subscribeEvents(listener: (events: JournalEvent[]) => void): () => void {
    this.#eventListeners.add(listener)
    return () => this.#eventListeners.delete(listener)
  }

  /**
   * Keep a task's evidence listing current while someone looks at it (the `task` topic). Returns the
   * function that stops following.
   */
  followTask(id: string): () => void {
    this.#followed.set(id, (this.#followed.get(id) ?? 0) + 1)
    // A listing that cannot be read now is read again by the next pass.
    void this.refresh(new Set([this.#layout.evidenceRoot])).catch(() => {})
    return () => {
      const count = (this.#followed.get(id) ?? 1) - 1
      if (count <= 0) {
        this.#followed.delete(id)
        this.#evidence.delete(id)
      } else this.#followed.set(id, count)
    }
  }

  /**
   * Re-read what changed. Calls are serialised; changes that arrive while a refresh runs are merged into
   * the next one. Resolves when the model includes everything reported before the call.
   */
  refresh(change: Set<string> | 'reconcile'): Promise<void> {
    if (this.#closed) return this.#queue
    if (this.#pending === null) {
      this.#pending = change
      const pass = this.#queue.then(async () => {
        const next = this.#pending
        this.#pending = null
        if (next !== null && !this.#closed) await this.#apply(next)
      })
      // A pass that fails (a file this process may not read, a link out of the roots) is the caller's to
      // report, but it must not end the chain: the next change or reconcile pass reads again.
      this.#queue = pass.catch(() => {})
      return pass
    }
    if (this.#pending !== 'reconcile') {
      if (change === 'reconcile') this.#pending = 'reconcile'
      else for (const path of change) this.#pending.add(path)
    }
    return this.#queue
  }

  async settled(): Promise<void> {
    await this.refresh(new Set())
  }

  /** Read on request, not kept: the plan's texts are large and only the card that shows them needs them. */
  discoveryPlan(): Promise<DiscoveryPlan | null> {
    const integration = this.#records.state?.integration ?? null
    return readDiscoveryPlan(this.#files, this.#layout.stateDir, integration, this.#previews)
  }

  async catchUp(): Promise<void> {
    await this.refresh(new Set([this.#layout.journalDir]))
  }

  close(): void {
    this.#closed = true
    this.#listeners.clear()
    this.#eventListeners.clear()
  }

  async #apply(change: Set<string> | 'reconcile'): Promise<void> {
    const layout = this.#layout
    const reconcile = change === 'reconcile'
    const paths = reconcile ? await this.#signatures.changed() : change
    if (!reconcile) await this.#signatures.changed(paths)
    for (const path of this.#unapplied) paths.add(path)
    // A file that could not be read may become readable without changing (a `chmod`): try it at every pass.
    if (reconcile) for (const problem of this.#problems.list()) paths.add(problem.path)
    this.#unapplied = paths
    const hit = (path: string) => paths.has(path)
    const under = (dir: string) => paths.has(dir) || [...paths].some((path) => path.startsWith(`${dir}/`))
    const records = this.#records
    const tasks = new Set<string>()
    const questions = new Set<string>()
    const relistTasks = paths.has(layout.tasksDir)
    const relistQuestions = paths.has(layout.escalationsDir)

    // Sealed files: integrity.json names every one whose content changed.
    const guard = this.#problems.guard
    if (hit(layout.integrity)) {
      const stamp = await guard(
        layout.integrity,
        () => readIntegrity(this.#files, layout),
        () => records.integrity,
      )
      for (const key of changedKeys(records.integrity, stamp)) paths.add(`${layout.stateDir}/${key}`)
      records.integrity = stamp
    }
    for (const path of paths) {
      const name = path.slice(path.lastIndexOf('/') + 1)
      if (isTransientName(name) || !name.endsWith('.json')) continue
      const id = name.slice(0, -5)
      if (path === `${layout.tasksDir}/${name}` && TASK_ID.test(id)) tasks.add(id)
      if (path === `${layout.escalationsDir}/${name}` && QUESTION_ID.test(id)) questions.add(id)
    }

    if (relistTasks) {
      const ids = new Set(
        await guard(
          layout.tasksDir,
          () => listTaskIds(this.#files, layout),
          () => [...records.tasks.keys()],
        ),
      )
      for (const id of records.tasks.keys()) if (!ids.has(id)) records.tasks.delete(id)
      for (const id of ids) if (!records.tasks.has(id)) tasks.add(id)
    }
    if (relistQuestions) {
      const ids = new Set(
        await guard(
          layout.escalationsDir,
          () => listQuestionIds(this.#files, layout),
          () => [...records.questions.keys()],
        ),
      )
      for (const id of records.questions.keys()) if (!ids.has(id)) records.questions.delete(id)
      for (const id of ids) if (!records.questions.has(id)) questions.add(id)
    }
    await Promise.all([
      ...[...tasks].map(async (id) => {
        this.#taskReads += 1
        const task = await guard(
          layout.task(id),
          () => readTaskFile(this.#files, layout, id),
          (problem) => unreadableTask(id, problem, records.tasks.get(id)),
        )
        if (task === null) records.tasks.delete(id)
        else records.tasks.set(id, task)
      }),
      ...[...questions].map(async (id) => {
        const question = await guard(
          layout.escalation(id),
          () => readQuestionFile(this.#files, layout, id),
          (problem) => unreadableQuestion(id, problem, records.questions.get(id)),
        )
        if (question === null) records.questions.delete(id)
        else records.questions.set(id, question)
      }),
    ])

    if (hit(layout.config)) {
      records.config = await guard(
        layout.config,
        () => readConfigFile(this.#files, layout),
        () => records.config,
      )
    }
    const facts = records.config.facts
    const files = this.#files
    // Each changed record is read once; the reads run together. One that cannot be read keeps its last value.
    const keep = <K extends keyof ProjectRecords>(path: string, key: K, read: () => Promise<ProjectRecords[K]>) =>
      [
        hit(path) || ((key === 'waiting' || key === 'requests') && under(path)),
        async () => {
          records[key] = await guard(path, read, () => records[key])
        },
      ] as [boolean, () => Promise<void>]
    const reads: [boolean, () => Promise<void>][] = [
      keep(layout.state, 'state', () => readStateFile(files, layout)),
      keep(layout.lock, 'lock', () => readLockFile(files, layout)),
      keep(layout.activity, 'activity', () => readActivity(files, layout)),
      keep(layout.pause, 'paused', async () => {
        const bytes = await files.read(layout.pause)
        return bytes === null ? null : readPause(bytes)
      }),
      keep(layout.halt, 'halted', async () => {
        const bytes = await files.read(layout.halt)
        return bytes === null ? null : readHalt(bytes)
      }),
      keep(layout.waitingDir, 'waiting', () => readWaitingFiles(files, layout)),
      keep(layout.requestsDir, 'requests', () => readRequestFiles(files, layout)),
      keep(layout.notes, 'notes', async () => readNotes(await files.read(layout.notes))),
      keep(layout.decisions, 'decisions', async () =>
        readDirective('decisions', await files.read(layout.decisions), facts),
      ),
      keep(layout.lessons, 'lessons', async () => readDirective('lessons', await files.read(layout.lessons), facts)),
      keep(layout.discovery, 'discovery', () => readDiscoveryFile(files, layout)),
      keep(layout.checkpoint, 'checkpoint', async () => readCheckpoint(await files.read(layout.checkpoint))),
    ]
    await Promise.all(reads.filter(([wanted]) => wanted).map(([, read]) => read()))
    // Element states hash the plan with the configuration, the goal and the integration commit.
    if (hit(layout.discovery) || hit(layout.config) || hit(layout.goalLock) || hit(layout.state)) {
      await this.#readDiscoveryView()
    }

    // The journal (a cheap read of nothing when nothing was appended), then the numbered records its events
    // or the directories say changed, and those still running.
    const kinds = new Set<RecordKind>()
    if (reconcile || under(layout.journalDir)) for (const kind of await this.#pollJournal()) kinds.add(kind)
    for (const kind of Object.keys(RECORD_DIRS) as RecordKind[]) if (under(layout.recordsDir(kind))) kinds.add(kind)
    if (kinds.size > 0) await this.#rereadRecords(kinds)
    // A record whose result file was missing may have finished inside its directory, which is not watched.
    if (reconcile) await this.#recheckRunning()

    const evidenceChanged = (reconcile || under(layout.evidenceRoot)) && (await this.#refreshEvidence())
    // The inboxes are in the work root, which is not watched: looked at on every pass, and only while a
    // running try has been told something.
    const guidedChanged = await this.#refreshGuided()
    const describedChanged = await this.#describeForeign()
    this.#publish(evidenceChanged || guidedChanged || describedChanged)
    this.#unapplied = new Set()
  }

  /** Ratchet's trace over the approved plan, else the mission's requirements; kept while neither is re-read. */
  #traceOf(records: ProjectRecords): ReturnType<typeof requirementTrace> {
    const { discovery, config } = records
    if (this.#trace?.discovery !== discovery || this.#trace.config !== config) {
      this.#trace = {
        discovery,
        config,
        of: requirementTrace({
          discovery: discovery?.approved ?? null,
          missionRequirements: config.facts.mission.requirements,
        }),
      }
    }
    return this.#trace.of
  }

  /** An alert keeps the moment it was first seen while it lasts: a condition with no time of its own gets one. */
  #steadyAlerts(alerts: Alert[]): Alert[] {
    const steady = alerts.map((alert) => ({ ...alert, since: this.#alertSince.get(alert.id) ?? alert.since }))
    this.#alertSince = new Map(steady.map((alert) => [alert.id, alert.since]))
    return steady
  }

  async #readDiscoveryView(): Promise<void> {
    const integration = this.#records.state?.integration ?? null
    this.#discoveryView = await this.#problems.guard(
      this.#layout.discovery,
      () => readDiscoveryView(this.#files, this.#layout.stateDir, integration, this.#previews),
      () => this.#discoveryView,
    )
  }

  /** Read the journal's new events; returns the kinds of numbered record their results name. */
  async #pollJournal(): Promise<Set<RecordKind>> {
    const kinds = new Set<RecordKind>()
    const batch = await this.#problems.guard(
      this.#layout.journalDir,
      () => this.#tail.poll(),
      () => ({ events: [] as JournalEvent[], resynced: false, gap: null, malformed: 0, restarted: false }),
    )
    if (batch.restarted) {
      // Another journal from its start: what was learnt from the old one no longer holds.
      this.#facts = emptyFacts()
      this.#events = []
    }
    if (batch.events.length === 0) return kinds
    for (const event of batch.events) {
      applyEvent(this.#facts, event)
      const kind = RESULT_EVENTS[event.type]
      if (kind !== undefined) kinds.add(kind)
    }
    const first = this.#tail.firstRetained
    if (first !== null) forgetBefore(this.#facts, first)
    // Not `push(...events)`: the first read of a long journal holds more events than a call takes arguments.
    for (const event of batch.events) this.#events.push(event)
    if (this.#events.length > this.#keepEvents) this.#events.splice(0, this.#events.length - this.#keepEvents)
    for (const listener of this.#eventListeners) listener(batch.events)
    return kinds
  }

  async #rereadRecords(kinds: Set<RecordKind>): Promise<void> {
    const records = this.#records
    for (const kind of kinds) {
      const fresh = await this.#problems.guard(
        this.#layout.recordsDir(kind),
        () => readRecordSummaries(this.#files, this.#layout, kind),
        () => records.records.filter((record) => record.kind === kind),
      )
      records.records = [...records.records.filter((record) => record.kind !== kind), ...fresh]
    }
  }

  /** Re-read the records that had no result yet, once their result file exists. */
  async #recheckRunning(): Promise<void> {
    const records = this.#records
    const running = records.records.filter((record) => record.running)
    await Promise.all(
      running.map(async (record) => {
        const path = `${this.#layout.recordDir(record.kind, record.n)}/${RECORD_RESULT_FILE[record.kind]}`
        const fresh = await this.#problems.guard(
          path,
          async () =>
            (await this.#files.stat(path)) === null
              ? record
              : summarizeRecord(record.kind, record.n, await this.#files.read(path)),
          () => record,
        )
        records.records = records.records.map((entry) =>
          entry.kind === record.kind && entry.n === record.n ? fresh : entry,
        )
      }),
    )
  }

  /**
   * RS-1, RS-CMD: the project's own Ratchet line and its release's capabilities, from the same entry, so that a step
   * the standing offers is one that release has. Ruling 41: that entry is the project's one Ratchet (`ratchetOf`),
   * the one its commands run with: the schedule's, else the registered one, else, for an operate project with
   * neither, this server's own copy.
   */
  #release(): { capabilities: string[] | null; ratchet: string[] | null; line: RatchetLine | null } {
    const project = {
      ...this.#project,
      ratchet: { ...this.#project.ratchet, schedule: this.#schedule.entry ?? this.#project.ratchet.schedule },
    }
    // Ruling 41: the one Ratchet the commands service runs this project's commands with, too.
    const { entry } = ratchetOf(project)
    const line = ratchetLineOf(project, entry)
    return { capabilities: releaseCapabilities(entry), ratchet: line?.argv ?? null, line }
  }

  /**
   * RS-1 S7: ask git, once per commit, for the subject and author of work no task made that the journal does not
   * describe (kept when the integration branch was put back). Read-only git (`git/readonly.ts`). True when an
   * answer arrived.
   */
  async #describeForeign(): Promise<boolean> {
    const unknown = this.#facts.setAside.filter((work) => work.subject === null && !this.#described.has(work.commit))
    if (unknown.length === 0) return false
    this.#git ??= createReadonlyGit(this.#project.repo)
    for (const work of unknown) {
      const line = await this.#git.text('log', ['-1', '--format=%s%x00%an', work.commit, '--']).catch(() => null)
      const [subject, author] = line === null ? [] : line.trimEnd().split('\0')
      this.#described.set(work.commit, line === null ? null : { subject: subject || null, author: author || null })
    }
    return true
  }

  /**
   * Look for the runner's receipt of a message `task tell` wrote to a running try's inbox (DESIGN §11.5): only
   * of the task's own live messages, as Ratchet counts only receipts of its entries; a try found guided stays
   * so while it runs. True when the set changed.
   */
  async #refreshGuided(): Promise<boolean> {
    const before = this.#guidedRunning
    const running = new Map<string, Task>()
    for (const task of this.#records.tasks.values()) {
      if (task.status === 'running' && task.lease !== null) running.set(tryKey(task.id, task.lease.attempt), task)
    }
    const next = new Set([...before].filter((key) => running.has(key)))
    const looked = [...running].filter(([key, task]) => !next.has(key) && this.#facts.liveTold.has(task.id))
    if (looked.length > 0) {
      const activity = await this.#files.read(this.#layout.activity).catch(() => null)
      const keys = new Set(looked.map(([key]) => key))
      const inboxes = workerInboxes(activity).filter((entry) => keys.has(tryKey(entry.taskId, entry.attempt)))
      for (const worker of await guidedInboxes(this.#files, inboxes, this.#facts.liveTold)) {
        next.add(tryKey(worker.taskId, worker.attempt))
      }
    }
    this.#guidedRunning = next
    return next.size !== before.size || [...next].some((key) => !before.has(key))
  }

  /** List the evidence of followed tasks; true when a listing changed. */
  async #refreshEvidence(): Promise<boolean> {
    let changed = false
    for (const id of this.#followed.keys()) {
      if (!TASK_ID.test(id)) continue
      const dir = `${this.#layout.evidenceRoot}/${id}`
      const listing = await this.#problems.guard(
        dir,
        async () => {
          const found = new Map<number, string[]>()
          const tries = ((await this.#files.list(dir)) ?? []).filter((name) => RECORD_NUMBER.test(name) || name === '0')
          for (const name of tries) {
            const names = ((await this.#files.list(`${dir}/${name}`)) ?? []).filter((file) => !isTransientName(file))
            found.set(Number(name), names.sort())
          }
          return found
        },
        () => this.#evidence.get(id) ?? new Map<number, string[]>(),
      )
      const before = JSON.stringify([...(this.#evidence.get(id) ?? new Map()).entries()])
      if (before !== JSON.stringify([...listing.entries()])) changed = true
      this.#evidence.set(id, listing)
    }
    return changed
  }

  /** Recompute the view; when anything differs, make a new revision and tell the subscribers. */
  #publish(force = false): void {
    // A refresh that was under way when the index closed changes nothing any more (its inputs may be gone).
    if (this.#closed) return
    const records = this.#records
    const now = this.#now()
    const lock = lockView(records.lock, records.config.facts, now, this.#proc)
    const interval = this.#schedule.intervalSec
    const lastCycle = this.#facts.lastCycle
    const supervisor: Supervisor = {
      ...supervisorOf(records, this.#facts, lock, now),
      release: releaseOf(this.#schedule.entry ?? null),
      schedule:
        this.#schedule.unit === null
          ? null
          : {
              unit: this.#schedule.unit,
              // Whether it runs now is systemd's to say, and this server never runs `systemctl`.
              active: null,
              enabled: this.#schedule.enabled ?? null,
              lastRunAt: lastCycle?.startedAt ?? null,
              nextRunAt:
                interval === null || !lastCycle?.endedAt
                  ? null
                  : new Date(Date.parse(lastCycle.endedAt) + interval * 1000).toISOString(),
            },
    }
    const activities = activitiesOf(records, records.tasks, this.#facts, lock)
    if (activities.some((activity) => activity.kind === 'worker')) this.#workerSeenAt = now.toISOString()
    const lastWorkerAt =
      [this.#workerSeenAt, this.#facts.lastWorkerEnd]
        .filter((at): at is string => at !== null)
        .sort()
        .at(-1) ?? null
    const questions = [
      ...decisionsOf(records.discovery, this.#discoveryView),
      ...[...records.questions.values()].map((question) =>
        withCauseEnded(questionOf(question, records.tasks, this.#facts), this.#facts, supervisor.halted !== null),
      ),
    ]
    const flowing = [...new Set(activities.flatMap((activity) => (activity.taskId === null ? [] : [activity.taskId])))]
    const runOrder = runOrderOf(records.tasks, records.state, questions, this.#facts.entryChecks, this.#discoveryView, {
      paths: serializedPaths(records.config.facts),
      flowing,
    })
    // Since when a task has been in line while no worker ran (the idle-with-work alert counts from then).
    const workWaits =
      runOrder.entries.some((entry) => entry.position !== null) &&
      !activities.some((activity) => activity.kind === 'worker')
    this.#workWaitingSince = workWaits ? (this.#workWaitingSince ?? now.toISOString()) : null
    const runStateInput = {
      supervisor,
      activities,
      runOrder,
      now,
      lastWorkerAt,
      watchingSince: this.#watchingSince,
      scheduleIntervalSec: interval,
      budgetBlocks: this.#facts.budgetBlocks,
      plannerBudget: plannerBudgetOf(records.config.facts),
      ...(this.#idleAfterMs === undefined ? {} : { idleAfterMs: this.#idleAfterMs }),
    }
    const runStateBase = runStateOf(runStateInput)
    const release = this.#release()
    const runState: RunState = {
      ...runStateBase,
      ratchet: release.line,
      ...standingOf({
        supervisor,
        runState: runStateBase,
        reasonNow: activities.some((activity) => activity.kind === 'worker') ? null : idleReasonOf(runStateInput),
        facts: this.#facts,
        config: records.config.facts,
        questions,
        holdQuestions: holdQuestionsOf(records.questions.values()),
        requests: records.requests,
        state: records.state,
        tasks: [...records.tasks.values()],
        suiteRunning: activities.some((activity) => activity.kind === 'regression'),
        described: (commit) => this.#described.get(commit) ?? null,
        capabilities: release.capabilities,
        ratchet: release.ratchet,
        repo: this.#project.repo,
        stateDir: this.#layout.stateDir,
        now,
      }),
    }
    const health = this.#healthNow(now)
    const trace = this.#traceOf(records)
    const view: ProjectView = {
      project: this.#project,
      supervisor,
      runState,
      tasks: [...records.tasks.values()].map((task: Task) => ({
        ...taskSummary(task, this.#facts, trace?.(task) ?? null, this.#guidedRunning),
        held: taskHeldOf(task, this.#facts, questions, release),
      })),
      questions,
      activities,
      waiting: waitingOf(records, this.#proc),
      runOrder,
      alerts: this.#steadyAlerts(
        alertsOf({
          questions,
          supervisor,
          runState,
          runOrder,
          health,
          tasks: records.tasks,
          takenBack: this.#facts.takenBack,
          workWaitingSince: this.#workWaitingSince,
          now,
          prefs: this.#alertPrefs(),
          unreadable: this.#problems.list().map((entry) => ({
            ...entry,
            path: entry.path.startsWith(`${this.#layout.stateDir}/`)
              ? entry.path.slice(this.#layout.stateDir.length + 1)
              : entry.path,
          })),
        }),
      ),
      health,
    }
    const entities = entityMap([
      { entity: 'project', id: SINGLETON_ID, value: view.project },
      { entity: 'supervisor', id: SINGLETON_ID, value: view.supervisor },
      { entity: 'runState', id: SINGLETON_ID, value: view.runState },
      { entity: 'runOrder', id: SINGLETON_ID, value: view.runOrder },
      { entity: 'health', id: SINGLETON_ID, value: view.health },
      ...view.tasks.map((task) => ({ entity: 'task', id: task.id, value: task })),
      ...view.questions.map((question) => ({ entity: 'question', id: question.id, value: question })),
      ...view.activities.map((activity) => ({ entity: 'activity', id: activity.id, value: activity })),
      ...view.waiting.map((command) => ({ entity: 'waiting', id: String(command.pid), value: command })),
      ...view.alerts.map((alert) => ({ entity: 'alert', id: alert.id, value: alert })),
    ])
    const changes = diffEntities(this.#entities, entities)
    this.#view = view
    this.#entities = entities
    if (changes.length === 0 && !force && this.#rev > FIRST_REVISION) return
    this.#rev += 1
    this.#history.push({ rev: this.#rev, changes })
    if (this.#history.length > this.#keepRevisions) this.#history.splice(0, this.#history.length - this.#keepRevisions)
    for (const listener of this.#listeners) listener(this.#rev, changes)
  }

  /**
   * Health over the last 24 hours and all time. Its windows slide with the clock, so it is recomputed when the
   * journal or the ledger moved, and otherwise once a minute: not at every reconcile pass.
   */
  #healthNow(now: Date): RunHealth {
    const facts = this.#records.config.facts
    const key = `${this.#facts.lastSeq}:${this.#taskReads}:${facts.budget.frontier.maxUsdPerDay}:${JSON.stringify(pricingOf(facts))}`
    const cached = this.#health
    if (cached !== null && cached.key === key && now.getTime() - cached.at < 60_000) return cached.value
    const value = healthOf({
      tasks: [...this.#records.tasks.values()],
      events: this.#facts.healthEvents,
      firstAt: this.#facts.firstAt,
      state: this.#records.state,
      facts: this.#records.config.facts,
      now,
    })
    this.#health = { key, at: now.getTime(), value }
    return value
  }
}

/** The keys of `integrity.json` whose hash differs between two stamps (added, changed or removed). */
function changedKeys(before: IntegrityStamp | null, after: IntegrityStamp | null): string[] {
  const keys = new Set([...Object.keys(before?.files ?? {}), ...Object.keys(after?.files ?? {})])
  return [...keys].filter((key) => before?.files[key] !== after?.files[key] && !key.startsWith('/'))
}
