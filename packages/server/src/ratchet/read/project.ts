/**
 * Read a whole state directory, or one record of it, through the read-only file layer. Each function lists
 * or reads, then hands the bytes to a pure reader; nothing here interprets a record. The live index (A3)
 * calls `readProjectRecords` once and the single-record functions when the watcher reports a change.
 *
 * A file that exists but cannot be read is not an error of the whole read when a `ReadGuard` is given: the
 * task or question it held is kept with a `problem`, any other record reads as absent, and the guard keeps
 * the list of what failed (`problems.ts`).
 */
import type {
  ActivityFile,
  DiscoveryRecord,
  LockRecord,
  Note,
  QuestionDetail,
  RecordKind,
  RecordSummary,
  RequestFile,
  StateRecord,
  Task,
  WaitingCommand,
} from '@ratchet-ui/shared'
import type { ReadonlyFiles } from '../../module.ts'
import {
  isTransientName,
  QUESTION_ID,
  RECORD_DIRS,
  RECORD_NUMBER,
  RECORD_RESULT_FILE,
  type StateLayout,
  TASK_ID,
} from '../paths.ts'
import { type ProjectConfig, readConfig } from './config.ts'
import { type ReadGuard, unguarded } from './problems.ts'
import {
  decodeJson,
  readActivityFile,
  readDiscovery,
  readHalt,
  readLock,
  readPause,
  readQuestion,
  readRequest,
  readState,
  readTask,
  readWaiting,
  summarizeRecord,
} from './records.ts'
import { readCheckpoint, readDirective, readNotes } from './text.ts'

export interface DirectiveFile {
  text: string
  chars: number
  limit: number | null
  inBriefs: number | null
}

/** `integrity.json`: the per-file hashes and the committed journal length (ARCHITECTURE §4.1). */
export interface IntegrityStamp {
  files: Record<string, string>
  journal: { bytes: number; seq: number } | null
  pending: { path: string } | null
}

/** Everything a state directory holds that the interface shows, read at one moment. */
export interface ProjectRecords {
  config: ProjectConfig
  state: StateRecord | null
  tasks: Map<string, Task>
  questions: Map<string, QuestionDetail>
  lock: LockRecord | null
  activity: ActivityFile | null
  /** Every `waiting/<pid>.json`, live or not; the index decides which processes are alive. */
  waiting: WaitingCommand[]
  /** Every `requests/<id>.json`, applied or not (FLOW.md F1). */
  requests: RequestFile[]
  paused: { at: string | null; by: string | null } | null
  halted: { reason: string; at: string | null } | null
  notes: Note[]
  decisions: DirectiveFile
  lessons: DirectiveFile
  discovery: DiscoveryRecord | null
  records: RecordSummary[]
  checkpoint: string | null
  integrity: IntegrityStamp | null
}

/** Names in a directory that are records: not temporary, not a mutex, matching `pattern`, sorted. */
export async function recordNames(files: Pick<ReadonlyFiles, 'list'>, dir: string, pattern: RegExp): Promise<string[]> {
  const names = (await files.list(dir)) ?? []
  return names.filter((name) => !isTransientName(name) && pattern.test(name)).sort()
}

export async function listTaskIds(files: ReadonlyFiles, layout: StateLayout): Promise<string[]> {
  const names = await recordNames(files, layout.tasksDir, /\.json$/)
  return names.map((name) => name.slice(0, -5)).filter((id) => TASK_ID.test(id))
}

export async function listQuestionIds(files: ReadonlyFiles, layout: StateLayout): Promise<string[]> {
  const names = await recordNames(files, layout.escalationsDir, /\.json$/)
  return names
    .map((name) => name.slice(0, -5))
    .filter((id) => QUESTION_ID.test(id))
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
}

/** A record is known by its file name; one whose own id differs keeps the file's id and is marked. */
function namedAs<T extends { id: string; problem?: string | undefined }>(record: T, id: string): T {
  if (record.id === id) return record
  const note = `the record's id is ${JSON.stringify(record.id)}, its file is named ${id}`
  return { ...record, id, problem: record.problem === undefined ? note : `${record.problem}; ${note}` }
}

/** A task whose file exists but cannot be read: known by its file name, marked with why. */
export function unreadableTask(id: string, problem: string, previous?: Task): Task {
  return { ...(previous ?? readTask(JSON.stringify({ id }))), id, problem: `its file could not be read: ${problem}` }
}

/** A question whose file exists but cannot be read. */
export function unreadableQuestion(id: string, problem: string, previous?: QuestionDetail): QuestionDetail {
  return {
    ...(previous ?? readQuestion(JSON.stringify({ id }))),
    id,
    problem: `its file could not be read: ${problem}`,
  }
}

/** One task, or null when its file does not exist (any more). */
export async function readTaskFile(files: ReadonlyFiles, layout: StateLayout, id: string): Promise<Task | null> {
  const bytes = await files.read(layout.task(id))
  return bytes === null ? null : namedAs(readTask(bytes), id)
}

export async function readQuestionFile(
  files: ReadonlyFiles,
  layout: StateLayout,
  id: string,
): Promise<QuestionDetail | null> {
  const bytes = await files.read(layout.escalation(id))
  return bytes === null ? null : namedAs(readQuestion(bytes), id)
}

export async function readStateFile(files: ReadonlyFiles, layout: StateLayout): Promise<StateRecord | null> {
  const bytes = await files.read(layout.state)
  return bytes === null ? null : readState(bytes)
}

export async function readLockFile(files: ReadonlyFiles, layout: StateLayout): Promise<LockRecord | null> {
  const bytes = await files.read(layout.lock)
  return bytes === null ? null : readLock(bytes)
}

export async function readActivity(files: ReadonlyFiles, layout: StateLayout): Promise<ActivityFile | null> {
  const bytes = await files.read(layout.activity)
  return bytes === null ? null : readActivityFile(bytes)
}

// A queued command can disappear between listing and reading it. A missing
// file is normal here. A read error still goes through the caller's guard.
async function readQueue<T>(
  files: ReadonlyFiles,
  dir: string,
  pattern: RegExp,
  parse: (data: Buffer) => T,
): Promise<T[]> {
  const names = await recordNames(files, dir, pattern)
  const records = await Promise.all(names.map((name) => files.read(`${dir}/${name}`)))
  return records.flatMap((bytes) => (bytes === null ? [] : [parse(bytes)]))
}

export function readWaitingFiles(files: ReadonlyFiles, layout: StateLayout): Promise<WaitingCommand[]> {
  return readQueue(files, layout.waitingDir, /^\d+\.json$/, readWaiting)
}

export function readRequestFiles(files: ReadonlyFiles, layout: StateLayout): Promise<RequestFile[]> {
  return readQueue(files, layout.requestsDir, /\.json$/, readRequest)
}

export async function readConfigFile(files: ReadonlyFiles, layout: StateLayout): Promise<ProjectConfig> {
  return readConfig(await files.read(layout.config))
}

export async function readDiscoveryFile(files: ReadonlyFiles, layout: StateLayout): Promise<DiscoveryRecord | null> {
  const bytes = await files.read(layout.discovery)
  return bytes === null ? null : readDiscovery(bytes)
}

/** The summaries of one kind of numbered record, by number. */
export async function readRecordSummaries(
  files: ReadonlyFiles,
  layout: StateLayout,
  kind: RecordKind,
): Promise<RecordSummary[]> {
  const numbers = (await recordNames(files, layout.recordsDir(kind), RECORD_NUMBER)).map(Number).sort((a, b) => a - b)
  return Promise.all(
    numbers.map(async (n) =>
      summarizeRecord(kind, n, await files.read(`${layout.recordDir(kind, n)}/${RECORD_RESULT_FILE[kind]}`)),
    ),
  )
}

export async function readIntegrity(files: ReadonlyFiles, layout: StateLayout): Promise<IntegrityStamp | null> {
  const bytes = await files.read(layout.integrity)
  if (bytes === null) return null
  const decoded = decodeJson(bytes)
  if (!decoded.ok || decoded.value === null || typeof decoded.value !== 'object') return null
  const value = decoded.value as Record<string, unknown>
  const fileHashes: Record<string, string> = {}
  if (value.files !== null && typeof value.files === 'object') {
    for (const [key, hash] of Object.entries(value.files as Record<string, unknown>)) {
      if (typeof hash === 'string') fileHashes[key] = hash
    }
  }
  const journal = value.journal as { bytes?: unknown; seq?: unknown } | null | undefined
  const pending = value.pending as { path?: unknown } | null | undefined
  return {
    files: fileHashes,
    journal:
      journal && typeof journal.bytes === 'number' && typeof journal.seq === 'number'
        ? { bytes: journal.bytes, seq: journal.seq }
        : null,
    pending: pending && typeof pending.path === 'string' ? { path: pending.path } : null,
  }
}

/**
 * Read the whole state directory. Never throws for odd records; without a guard, input/output errors other
 * than absence do throw.
 */
export async function readProjectRecords(
  files: ReadonlyFiles,
  layout: StateLayout,
  guard: ReadGuard = unguarded,
): Promise<ProjectRecords> {
  const config = await guard(
    layout.config,
    () => readConfigFile(files, layout),
    (problem) => ({ ...readConfig(null), problem: `config.json could not be read: ${problem}` }),
  )
  const text = <T>(path: string, read: (bytes: Buffer | null) => T) =>
    guard(
      path,
      async () => read(await files.read(path)),
      () => read(null),
    )
  const [taskIds, questionIds] = await Promise.all([
    guard(
      layout.tasksDir,
      () => listTaskIds(files, layout),
      () => [],
    ),
    guard(
      layout.escalationsDir,
      () => listQuestionIds(files, layout),
      () => [],
    ),
  ])
  const [
    tasks,
    questions,
    state,
    lock,
    activity,
    waiting,
    requests,
    paused,
    halted,
    notes,
    decisions,
    lessons,
    discovery,
    checkpoint,
    integrity,
  ] = await Promise.all([
    Promise.all(
      taskIds.map((id) =>
        guard(
          layout.task(id),
          () => readTaskFile(files, layout, id),
          (problem) => unreadableTask(id, problem),
        ),
      ),
    ),
    Promise.all(
      questionIds.map((id) =>
        guard(
          layout.escalation(id),
          () => readQuestionFile(files, layout, id),
          (problem) => unreadableQuestion(id, problem),
        ),
      ),
    ),
    guard(
      layout.state,
      () => readStateFile(files, layout),
      () => null,
    ),
    guard(
      layout.lock,
      () => readLockFile(files, layout),
      () => null,
    ),
    guard(
      layout.activity,
      () => readActivity(files, layout),
      () => null,
    ),
    guard(
      layout.waitingDir,
      () => readWaitingFiles(files, layout),
      () => [],
    ),
    guard(
      layout.requestsDir,
      () => readRequestFiles(files, layout),
      () => [],
    ),
    text(layout.pause, (bytes) => (bytes === null ? null : readPause(bytes))),
    text(layout.halt, (bytes) => (bytes === null ? null : readHalt(bytes))),
    text(layout.notes, readNotes),
    text(layout.decisions, (bytes) => readDirective('decisions', bytes, config.facts)),
    text(layout.lessons, (bytes) => readDirective('lessons', bytes, config.facts)),
    guard(
      layout.discovery,
      () => readDiscoveryFile(files, layout),
      () => null,
    ),
    text(layout.checkpoint, readCheckpoint),
    guard(
      layout.integrity,
      () => readIntegrity(files, layout),
      () => null,
    ),
  ])
  const records = (
    await Promise.all(
      (Object.keys(RECORD_DIRS) as RecordKind[]).map((kind) =>
        guard(
          layout.recordsDir(kind),
          () => readRecordSummaries(files, layout, kind),
          () => [],
        ),
      ),
    )
  ).flat()
  return {
    config,
    state,
    tasks: new Map(tasks.flatMap((task) => (task === null ? [] : [[task.id, task] as const]))),
    questions: new Map(questions.flatMap((question) => (question === null ? [] : [[question.id, question] as const]))),
    lock,
    activity,
    waiting,
    requests,
    paused,
    halted,
    notes,
    decisions,
    lessons,
    discovery,
    records,
    checkpoint,
    integrity,
  }
}
