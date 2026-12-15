/**
 * Records one project's history while the server runs (ARCHITECTURE §8): after every revision of the live
 * index, each entity of the `project` topic whose content changed gets a new version, and so does the full
 * view of each task that changed or is running; every journal event is mirrored. At start the journal
 * still on disk is mirrored too, so history of events reaches back before the server first saw the project.
 *
 * Writes are batched (one transaction per `flushMs`): the observation time and journal `seq` of each change
 * are taken when the change is seen, not when it is written. Reads call `flush()` first.
 *
 * The recorder diffs whole views itself rather than trusting the index's change list, so whatever the index
 * puts in its view is recorded, and a restart records only what changed while the server was down.
 *
 * It also takes samples Ratchet keeps nowhere: the budget whenever it changes, and each activity and each
 * command waiting for the lock when it ends (for the time series of Health and Settings).
 */
import { type JournalEvent, type ProjectView, TASK_DETAIL_KIND } from '@ratchet-ui/shared'
import type { ProjectContext } from '../module.ts'
import { JournalTail } from '../ratchet/journal.ts'
import { stateLayout } from '../ratchet/paths.ts'
import { storedTaskView, VIEW_KINDS, viewEntries } from './entities.ts'
import type { HistoryStore, Sample, VersionOp } from './store.ts'

export interface RecorderOptions {
  store: HistoryStore
  context: ProjectContext
  now: () => Date
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
  /** How long changes are batched before one write. Default 1000 ms. */
  flushMs?: number
}

const recordKey = (kind: string, key: string) => `${kind}\0${key}`
const VIEW_KIND_SET = new Set(VIEW_KINDS)

/** How often a watching recorder says it still watches. */
export const WATCH_BEAT_MS = 60_000

/** Sample series. */
export const SERIES = {
  /** The day's cloud calls and dollars, whenever they change: `{ day, calls, usd }`. */
  budget: 'budget',
  /** An activity that ended: `{ kind, taskId, attempt, runner, startedAt, endedAt }`. */
  activity: 'activity',
  /** A command that stopped waiting for the lock: `{ command, since, endedAt }`. */
  wait: 'wait',
} as const

/** What is sampled when an entity of a kind ends, from its last version. */
function endSample(kind: string, json: string, endedAt: string): { series: string; value: unknown } | null {
  const value = JSON.parse(json) as Record<string, unknown>
  if (kind === 'activity')
    return {
      series: SERIES.activity,
      value: {
        kind: value.kind,
        taskId: value.taskId ?? null,
        attempt: value.attempt ?? null,
        runner: value.runner ?? null,
        startedAt: value.startedAt ?? null,
        endedAt,
      },
    }
  if (kind === 'waiting')
    return { series: SERIES.wait, value: { command: value.command ?? null, since: value.since ?? null, endedAt } }
  return null
}

export class ProjectRecorder {
  readonly projectId: string
  readonly #store: HistoryStore
  readonly #context: ProjectContext
  readonly #now: () => Date
  readonly #log: RecorderOptions['log']
  readonly #flushMs: number
  /** JSON of the newest version of each record, as seen (written or waiting to be written). */
  readonly #latest = new Map<string, string>()
  /** Row id of each record's open version in the database. */
  #open = new Map<string, number>()
  #ops: VersionOp[] = []
  #events: JournalEvent[] = []
  #samples: Sample[] = []
  #sampleSeq = 0
  /** The newest budget sample (JSON), to sample only changes. */
  #budget: string | null = null
  /**
   * Tasks named by journal events since the last capture: their full view may have changed with no change
   * of their summary (an `attempt.end` brings a try's run time and tool calls).
   */
  readonly #touched = new Set<string>()
  #timer: ReturnType<typeof setTimeout> | null = null
  /** When this recorder began watching, and the heartbeat that says it still is (a crash leaves a gap). */
  #watchFrom: number | null = null
  #heartbeat: ReturnType<typeof setInterval> | null = null
  #unsubscribe: (() => void)[] = []
  #startsAt: number | null = null
  #stopped = false
  /** Resolves once the recorder has its first view recorded and the journal on disk mirrored. */
  readonly ready: Promise<void>

  constructor(options: RecorderOptions) {
    this.projectId = options.context.project.id
    this.#store = options.store
    this.#context = options.context
    this.#now = options.now
    this.#log = options.log
    this.#flushMs = options.flushMs ?? 1000
    this.ready = this.#start()
  }

  get context(): ProjectContext {
    return this.#context
  }

  /** Where this project's history starts (epoch ms). */
  /** Where this project's history starts: where recording began, or later once old history was forgotten. */
  get startsAt(): number | null {
    return this.#startsAt === null ? null : (this.#store.startsAt(this.projectId) ?? this.#startsAt)
  }

  async #start(): Promise<void> {
    const store = this.#store
    const index = this.#context.index
    for (const [key, open] of store.openVersions(this.projectId)) {
      this.#open.set(key, open.id)
      this.#latest.set(key, open.json)
    }
    this.#budget = store.lastSample(this.projectId, SERIES.budget)
    // Subscribe before reading what exists, so nothing between the two is missed (writes are idempotent).
    this.#unsubscribe.push(
      index.subscribe(() => this.#guarded(() => this.#capture(false))),
      index.subscribeEvents((events) => this.#guarded(() => this.#queueEvents(events))),
    )
    // The first capture carries the very moment history starts, so that moment already has a view.
    const startedAt = this.#now().getTime()
    this.#startsAt = store.startProject(this.projectId, startedAt)
    this.#watchFrom = startedAt
    store.watchStart(this.projectId, startedAt)
    this.#heartbeat = setInterval(() => this.#guarded(() => this.#seen()), WATCH_BEAT_MS)
    this.#heartbeat.unref?.()
    this.#capture(true, startedAt)
    await this.#mirrorJournalOnDisk()
    this.flush()
  }

  /** Record that the server is still watching (at most a beat is lost if it stops without saying so). */
  #seen(): void {
    if (this.#stopped || this.#watchFrom === null) return
    this.#store.watchSeen(this.projectId, this.#watchFrom, this.#now().getTime())
  }

  /** Run a listener's work so that a failure of history never reaches the live index that called it. */
  #guarded(work: () => void): void {
    try {
      work()
    } catch (error) {
      this.#log?.('error', `history of ${this.projectId}: could not record a change (${String(error)})`)
    }
  }

  /**
   * Read the journal files still on disk from after the last mirrored `seq`. When the journal on disk is
   * another one than the one mirrored (the project's state was made again at the same path), the mirror
   * starts over with it.
   */
  async #mirrorJournalOnDisk(): Promise<void> {
    const journalDir = stateLayout(this.#context.project.stateDir).journalDir
    let tail = new JournalTail(this.#context.files, journalDir, this.#store.lastSeq(this.projectId) ?? 0)
    try {
      let batch = await tail.poll()
      const first = tail.firstRetained
      if (first !== null && this.#store.isOtherJournal(this.projectId, first)) {
        this.#journalStartedOver()
        tail = new JournalTail(this.#context.files, journalDir, 0)
        batch = await tail.poll()
      }
      this.#queueEvents(batch.events)
      if (batch.gap !== null)
        this.#log?.(
          'info',
          `history of ${this.projectId}: journal events ${batch.gap.from}–${batch.gap.to} were rotated away before they were mirrored`,
        )
    } catch (error) {
      this.#log?.('warn', `history of ${this.projectId}: could not read the journal on disk (${String(error)})`)
    }
  }

  /** Compare the index's view now with what was recorded last, and queue a version for each difference. */
  #capture(everyTask: boolean, at?: number): void {
    if (this.#stopped) return
    const index = this.#context.index
    let view: ProjectView
    try {
      view = index.view()
    } catch {
      return
    }
    const atMs = at ?? this.#now().getTime()
    const seq = view.supervisor.asOfSeq
    const seen = new Set<string>()
    const changedTasks = new Set<string>()
    for (const entry of viewEntries(view)) {
      const key = recordKey(entry.kind, entry.key)
      seen.add(key)
      if (this.#queue(key, entry.kind, entry.key, JSON.stringify(entry.value), atMs, seq)) {
        if (entry.kind === 'task') changedTasks.add(entry.key)
        if (entry.kind === 'question') {
          const taskId = (entry.value as { taskId: string | null }).taskId
          if (taskId !== null) changedTasks.add(taskId)
        }
      }
    }
    // Full task views: every task at start; then the tasks that changed, those the journal named since
    // the last capture, and those running (their current step changes with no change of the task record).
    const taskIds = new Set<string>()
    for (const task of view.tasks) {
      if (everyTask || changedTasks.has(task.id) || this.#touched.has(task.id) || task.running !== null)
        taskIds.add(task.id)
      seen.add(recordKey(TASK_DETAIL_KIND, task.id))
    }
    this.#touched.clear()
    for (const id of taskIds) {
      const detail = index.task(id)
      if (detail !== null)
        this.#queue(
          recordKey(TASK_DETAIL_KIND, id),
          TASK_DETAIL_KIND,
          id,
          JSON.stringify(storedTaskView(detail)),
          atMs,
          seq,
        )
    }
    for (const key of [...this.#latest.keys()]) {
      if (seen.has(key)) continue
      const [kind = '', id = ''] = key.split('\0')
      if (!VIEW_KIND_SET.has(kind) && kind !== TASK_DETAIL_KIND) continue
      const last = this.#latest.get(key)
      this.#queue(key, kind, id, null, atMs, seq)
      // An end seen at start happened while the server was down, at an unknown time: not sampled.
      const ended = everyTask || last === undefined ? null : endSample(kind, last, new Date(atMs).toISOString())
      if (ended !== null) this.#sample(ended.series, atMs, ended.value)
    }
    const { day, calls, usd } = view.supervisor.budget
    const budget = JSON.stringify({ day, calls, usd })
    if (budget !== this.#budget) {
      this.#budget = budget
      this.#sample(SERIES.budget, atMs, { day, calls, usd })
    }
  }

  #sample(series: string, atMs: number, value: unknown): void {
    this.#samples.push({ series, atMs, seq: this.#sampleSeq++, json: JSON.stringify(value) })
    this.#schedule()
  }

  /** Queue a version when the content differs from the newest one seen; true when queued. */
  #queue(key: string, kind: string, id: string, json: string | null, atMs: number, seq: number): boolean {
    const latest = this.#latest.get(key)
    if (json === null ? latest === undefined : latest === json) return false
    if (json === null) this.#latest.delete(key)
    else this.#latest.set(key, json)
    this.#ops.push({ kind, key: id, json, atMs, seq })
    this.#schedule()
    return true
  }

  #journalStartedOver(): void {
    this.#store.forgetJournal(this.projectId)
    this.#log?.('info', `history of ${this.projectId}: the journal started over; the mirror keeps the new one`)
  }

  #queueEvents(events: readonly JournalEvent[]): void {
    if (this.#stopped || events.length === 0) return
    for (const event of events) if (typeof event.taskId === 'string') this.#touched.add(event.taskId)
    this.#events.push(...events)
    this.#schedule()
  }

  #schedule(): void {
    if (this.#timer !== null) return
    this.#timer = setTimeout(() => this.flush(), this.#flushMs)
    this.#timer.unref?.()
  }

  /** Write everything queued, in one transaction. */
  flush(): void {
    if (this.#stopped) return
    // Journal events whose revision has not come yet: their tasks' views are taken now.
    if (this.#touched.size > 0) this.#guarded(() => this.#capture(false))
    if (this.#timer !== null) {
      clearTimeout(this.#timer)
      this.#timer = null
    }
    if (this.#ops.length === 0 && this.#events.length === 0 && this.#samples.length === 0) return
    const ops = this.#ops
    const events = this.#events
    const samples = this.#samples
    this.#ops = []
    this.#events = []
    this.#samples = []
    try {
      this.#store.transaction(() => {
        this.#store.applyOps(this.projectId, ops, this.#open)
        // A journal read again from its start reuses the old numbers: it is another journal (the state was
        // made again), and the mirror keeps only the new one.
        const earliest = events.reduce<JournalEvent | null>((a, b) => (a === null || b.seq < a.seq ? b : a), null)
        if (earliest !== null && this.#store.isOtherJournal(this.projectId, earliest)) this.#journalStartedOver()
        this.#store.appendEvents(this.projectId, events)
        this.#store.appendSamples(this.projectId, samples)
      })
    } catch (error) {
      // The batch is lost for history; the next capture records the state as it then is.
      this.#log?.('error', `history of ${this.projectId}: could not write ${ops.length} versions (${String(error)})`)
      const open = this.#store.openVersions(this.projectId)
      this.#open = new Map([...open].map(([key, version]) => [key, version.id]))
      this.#latest.clear()
      for (const [key, version] of open) this.#latest.set(key, version.json)
    }
  }

  /** Stop recording; what was queued is written. */
  stop(): void {
    if (this.#stopped) return
    for (const unsubscribe of this.#unsubscribe) unsubscribe()
    this.#unsubscribe = []
    if (this.#heartbeat !== null) clearInterval(this.#heartbeat)
    this.flush()
    this.#guarded(() => this.#seen())
    // From here on nothing is queued or written, also by a start that is still reading the journal.
    this.#stopped = true
  }
}
