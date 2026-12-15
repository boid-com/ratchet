/**
 * Turn what the scan found into `AgentRun` rows: join each candidate to its task, try, role, runner and
 * session (ARCHITECTURE §6, research 03 §3), and decide its status, outcome and usage. Pure.
 */
import {
  type Activity,
  type AgentRun,
  type JournalEvent,
  type RunSource,
  type RunStatus,
  type Runtime,
  recordRunId,
  type SourceKind,
  type SourceLimit,
  type Task,
  type TryWithoutRun,
  taskRunId,
} from '@ratchet-ui/shared'
import type { RunConfig, RunnerInfo } from './config.ts'
import { RATCHET_ROLE_OF } from './layout.ts'
import { runningCandidates } from './running.ts'
import type { FileInfo, RunCandidate } from './scan.ts'

export interface RunFacts {
  project: string
  config: RunConfig
  candidates: RunCandidate[]
  /** The DSH session log of a worker candidate, by the candidate's directory, when it exists. */
  sessionLogs: Map<string, { file: FileInfo; model: string | null }>
  tasks: Task[]
  journal: JournalEvent[]
  /** Activities of a live supervisor (an empty list when none is running). */
  activities: Activity[]
  /** A live supervisor holds the project (its `activity.json` names a running process). */
  supervisorAlive: boolean
  /**
   * Running tries whose runner has already given the worker an operator's message (its receipt in the inbox):
   * guided now, before Ratchet's record says so when it collects the run (GDN-5).
   */
  guided: readonly { taskId: string; attempt: number }[]
}

export interface RunsBuild {
  runs: AgentRun[]
  triesWithoutRun: TryWithoutRun[]
  /** The directory each run's captures are in, by run id. */
  dirs: Map<string, string>
}

/** What each source lacks (AGT-5). */
export const LIMITS_OF: Record<Exclude<SourceKind, 'console'>, SourceLimit[]> = {
  'dsh-session': [],
  'dsh-json': ['no-timestamps', 'strings-cut', 'no-input-messages'],
  'claude-stream': ['no-timestamps', 'reasoning-hidden'],
  'claude-jsonl': ['reasoning-hidden'],
  'codex-exec-text': ['no-timestamps', 'no-call-ids', 'reconstructed', 'total-tokens-only'],
  'plain-text': ['no-timestamps', 'reconstructed', 'no-usage'],
}

/** The steps of a try that come after its worker has finished. */
const AFTER_THE_WORKER = new Set(['check', 'regression', 'verify', 'integrate'])

/** Whether an activity started before a moment (ms); false when either time is unknown. */
function startedBefore(activity: Activity, at: number | null): boolean {
  if (at === null || activity.startedAt === null) return false
  const started = Date.parse(activity.startedAt)
  return !Number.isNaN(started) && started < at
}

const key = (taskId: string | null, attempt: number | null) => `${taskId}\u0000${attempt}`

interface JournalDigest {
  attemptStart: Map<string, JournalEvent>
  attemptEnd: Map<string, JournalEvent>
  /** Task-scoped results by type and task (+ try). */
  taskResult: Map<string, JournalEvent>
  /** Numbered-record results by type and `n`. */
  recordResult: Map<string, JournalEvent>
  steered: Set<string>
}

function digest(journal: JournalEvent[]): JournalDigest {
  const result: JournalDigest = {
    attemptStart: new Map(),
    attemptEnd: new Map(),
    taskResult: new Map(),
    recordResult: new Map(),
    steered: new Set(),
  }
  for (const event of journal) {
    const taskId = typeof event.taskId === 'string' ? event.taskId : null
    const attempt = typeof event.attempt === 'number' ? event.attempt : null
    const n = typeof event.n === 'number' ? event.n : null
    switch (event.type) {
      case 'attempt.start':
        result.attemptStart.set(key(taskId, attempt), event)
        break
      case 'attempt.end':
        result.attemptEnd.set(key(taskId, attempt), event)
        break
      case 'verify.result':
      case 'coach.result':
        result.taskResult.set(`${event.type}\u0000${key(taskId, attempt)}`, event)
        break
      case 'sizing.result':
        result.taskResult.set(`${event.type}\u0000${taskId}`, event)
        break
      case 'testfix.result':
        result.taskResult.set(`${event.type}\u0000${key(taskId, n)}`, event)
        break
      case 'plan.result':
      case 'manager.result':
      case 'audit.result':
      case 'canary.result':
        if (n !== null) result.recordResult.set(`${event.type}\u0000${n}`, event)
        break
      case 'guidance.delivered':
        result.steered.add(key(taskId, attempt))
        break
    }
  }
  return result
}

export function buildRuns(facts: RunFacts): RunsBuild {
  const journal = digest(facts.journal)
  const tasks = new Map(facts.tasks.map((task) => [task.id, task]))
  const running = runningCandidates(facts)
  const unsorted = facts.candidates.map((candidate) =>
    candidate.role === 'worker'
      ? workerRun(candidate, facts, tasks.get(candidate.taskId ?? ''), journal, running.has(candidate))
      : roleRun(candidate, facts, journal, running.has(candidate)),
  )
  const runs = [...unsorted].sort(
    (a, b) =>
      Number(b.status === 'running') - Number(a.status === 'running') ||
      (b.startedAt ?? '').localeCompare(a.startedAt ?? '') ||
      a.id.localeCompare(b.id),
  )
  const workers = new Set(facts.candidates.filter((c) => c.role === 'worker').map((c) => key(c.taskId, c.attempt)))
  const triesWithoutRun: TryWithoutRun[] = []
  for (const task of facts.tasks) {
    for (const attempt of task.attempts) {
      if (!workers.has(key(task.id, attempt.n))) {
        triesWithoutRun.push({ taskId: task.id, attempt: attempt.n, outcome: attempt.outcome })
      }
    }
  }
  const dirs = new Map(unsorted.map((run, i) => [run.id, (facts.candidates[i] as RunCandidate).dir]))
  return { runs, triesWithoutRun, dirs }
}

function iso(ms: number | null | undefined): string | null {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString()
}

function runnerOf(config: RunConfig, name: string | null): RunnerInfo | null {
  return name === null ? null : (config.runners[name] ?? null)
}

function streamSource(file: FileInfo, kind: Exclude<SourceKind, 'console'>, primary: boolean): RunSource {
  return {
    kind,
    path: file.path,
    bytes: file.size,
    modifiedAt: iso(file.mtimeMs) as string,
    primary,
    limits: LIMITS_OF[kind],
  }
}

/** The source kind of a runner's stdout copy: from the runner's format, else from what its first line shows. */
function stdoutKind(runner: RunnerInfo | null, candidate: RunCandidate): Exclude<SourceKind, 'console'> {
  if (runner?.format === 'dsh-json') return 'dsh-json'
  if (runner?.format === 'claude-stream-json') return 'claude-stream'
  if (runner === null && (candidate.head?.source === 'dsh-json' || candidate.head?.source === 'claude-stream')) {
    return candidate.head.source
  }
  return 'plain-text'
}

/**
 * The run's own output files as sources. Codex writes the conversation to stderr and only its final message
 * to stdout; every other runner writes its stream (or plain text) to stdout. `primary`: whether the
 * conversation is the run's primary source (a DSH session log, when there is one, is).
 */
function outputSources(candidate: RunCandidate, runner: RunnerInfo | null, primary: boolean): RunSource[] {
  if (candidate.head?.source === 'codex-exec-text' && candidate.err !== null) {
    const log: RunSource = {
      ...streamSource(candidate.err, 'codex-exec-text', primary),
      limits: candidate.head.noReasoning
        ? [...LIMITS_OF['codex-exec-text'], 'no-reasoning']
        : LIMITS_OF['codex-exec-text'],
    }
    const final: RunSource[] =
      candidate.out === null
        ? []
        : [{ ...streamSource(candidate.out, 'plain-text', false), limits: ['final-text-only'] }]
    return [log, ...final]
  }
  return candidate.out === null ? [] : [streamSource(candidate.out, stdoutKind(runner, candidate), primary)]
}

/**
 * When the worker itself stopped: its start plus the run time Ratchet measured (`attempt.end.ms`). The try's
 * own end comes later, after the check and the review, and is not the worker's (r-lane-c-pass-4 item 3).
 */
function workerEnd(startedAt: string | null, ms: number | null): string | null {
  if (startedAt === null || ms === null || ms <= 0) return null
  const start = Date.parse(startedAt)
  return Number.isNaN(start) ? null : new Date(start + ms).toISOString()
}

function emptyUsage(): AgentRun['usage'] {
  return {
    inputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    outputTokens: null,
    totalTokens: null,
    usd: null,
    toolCalls: null,
    toolErrors: null,
    usdEstimated: false,
  }
}

function workerRun(
  candidate: RunCandidate,
  facts: RunFacts,
  task: Task | undefined,
  journal: JournalDigest,
  isRunning: boolean,
): AgentRun {
  const taskId = candidate.taskId as string
  const attempt = candidate.attempt as number
  const record = task?.attempts.find((entry) => entry.n === attempt) ?? null
  const start = journal.attemptStart.get(key(taskId, attempt))
  const end = journal.attemptEnd.get(key(taskId, attempt))
  const runnerName = record?.runner ?? str(start?.runner) ?? str(end?.runner) ?? facts.config.roles.worker?.[0] ?? null
  const runner = runnerOf(facts.config, runnerName)
  const session = facts.sessionLogs.get(candidate.dir) ?? null
  const sources: RunSource[] = []
  if (session !== null) sources.push(streamSource(session.file, 'dsh-session', true))
  sources.push(...outputSources(candidate, runner, session === null))
  // Running while a live supervisor runs it. A try a live supervisor is checking or reviewing has a finished
  // worker. A try with no recorded end is otherwise still the live supervisor's (setting up, between two
  // steps: the worker's output exists a moment before its activity does). With no live supervisor (it died
  // and left its lease), the run is not running and its state is unknown until Ratchet records the end.
  // A check of the try comes after the worker only once its brief exists: Ratchet's re-admission check of the
  // try runs before the brief is written (`attempt.mjs` step 3), and `activity.json` and the run's files are not
  // read at one instant, so a build can pair that check with the worker's first files (C5.2 under load).
  const briefAt = candidate.prompt?.mtimeMs ?? null
  const workerDone = facts.activities.some(
    (activity) =>
      activity.taskId === taskId &&
      (activity.attempt === null || activity.attempt === attempt) &&
      AFTER_THE_WORKER.has(activity.kind) &&
      !startedBefore(activity, briefAt),
  )
  const status: RunStatus = isRunning
    ? 'running'
    : record !== null || end !== undefined || workerDone
      ? 'finished'
      : facts.supervisorAlive
        ? 'running'
        : 'unknown'
  const usage = emptyUsage()
  usage.toolCalls = num(end?.toolCalls) ?? record?.toolCalls ?? null
  usage.outputTokens = num(end?.outputTokens) ?? record?.outputTokens ?? null
  const startedAt = record?.startedAt ?? str(start?.ts) ?? iso(candidate.prompt?.mtimeMs)
  return {
    id: taskRunId(taskId, attempt, 'worker'),
    project: facts.project,
    role: 'worker',
    purpose: 'worker',
    taskId,
    attempt,
    record: null,
    variant: null,
    runtime: runner?.runtime ?? (session !== null ? 'dsh' : null),
    runner: runnerName,
    model: candidate.head?.model ?? session?.model ?? null,
    sessionId: candidate.head?.sessionId ?? null,
    cwd: candidate.head?.cwd ?? null,
    startedAt,
    endedAt:
      status === 'running'
        ? null
        : (workerEnd(startedAt, num(end?.ms)) ?? record?.endedAt ?? str(end?.ts) ?? iso(candidate.out?.mtimeMs)),
    limitSeconds: facts.config.limits.worker ?? null,
    status,
    ended: status === 'running' ? null : endingOf(record?.ended ?? end?.ended),
    killReason: status === 'running' ? null : (record?.killReason ?? str(end?.killReason)),
    outcome: status === 'running' ? null : (record?.outcome ?? str(end?.outcome)),
    usage,
    steered:
      journal.steered.has(key(taskId, attempt)) ||
      (record as { steered?: unknown } | null)?.steered === true ||
      facts.guided.some((entry) => entry.taskId === taskId && entry.attempt === attempt),
    sources,
  }
}

function roleRun(candidate: RunCandidate, facts: RunFacts, journal: JournalDigest, isRunning: boolean): AgentRun {
  const ratchetRole = RATCHET_ROLE_OF[candidate.role]
  const runnerName =
    candidate.result?.runner ?? (ratchetRole === null ? null : (facts.config.roles[ratchetRole]?.[0] ?? null))
  const runner = runnerOf(facts.config, runnerName)
  const codex = candidate.head?.source === 'codex-exec-text'
  const sources = outputSources(candidate, runner, true)
  const ended = journalResult(candidate, journal)
  const status: RunStatus = isRunning
    ? 'running'
    : candidate.result !== null || ended !== undefined || (candidate.out?.size ?? 0) > 0
      ? 'finished'
      : 'unknown'
  const usage = emptyUsage()
  const tokens = candidate.result?.tokens ?? null
  if (codex) {
    usage.totalTokens = candidate.tokensUsed
  } else if (tokens !== null) {
    usage.inputTokens = tokens.input
    usage.outputTokens = tokens.output
    usage.cacheReadTokens = tokens.cacheRead
    usage.cacheWriteTokens = tokens.cacheWrite
    usage.totalTokens = tokens.total
  }
  usage.usd = candidate.result?.usd ?? null
  // A `text` runner reports no tool calls (Ratchet records 0): that is "not reported", not zero.
  if (!codex && runner?.format !== 'text') {
    usage.toolCalls = candidate.result?.toolCalls ?? null
    usage.toolErrors = candidate.result?.toolErrors ?? null
  }
  const id =
    candidate.taskId !== null && candidate.role !== 'canary'
      ? taskRunId(
          candidate.taskId,
          candidate.attempt ?? 0,
          candidate.purpose === 'verify' ? 'verify' : candidate.role,
          candidate.record,
        )
      : recordRunId(candidate.role, candidate.record ?? 0, candidate.variant)
  const runtime: Runtime | null = codex ? 'codex' : (runner?.runtime ?? null)
  // The agent's last write is when it ended; the result record is written later, after its actions ran.
  const lastWrite = Math.max(candidate.out?.mtimeMs ?? 0, candidate.err?.mtimeMs ?? 0)
  const endedAt =
    status === 'running' ? null : lastWrite > 0 ? iso(lastWrite) : (candidate.result?.at ?? str(ended?.ts))

  return {
    id,
    project: facts.project,
    role: candidate.role,
    purpose: candidate.purpose,
    taskId: candidate.taskId,
    attempt: candidate.attempt,
    record: candidate.record,
    variant: candidate.variant,
    runtime,
    runner: runnerName,
    model: candidate.head?.model ?? null,
    sessionId: candidate.head?.sessionId ?? null,
    cwd: candidate.head?.cwd ?? null,
    startedAt: iso(candidate.prompt?.mtimeMs ?? candidate.err?.mtimeMs ?? candidate.out?.mtimeMs),
    endedAt,
    limitSeconds: ratchetRole === null ? null : (facts.config.limits[ratchetRole] ?? null),
    status,
    ended: status === 'running' ? null : endingOf(candidate.result?.ended),
    killReason: status === 'running' ? null : (candidate.result?.killReason ?? null),
    outcome: status === 'running' ? null : (candidate.result?.outcome ?? outcomeOf(ended)),
    usage,
    steered: false,
    sources,
  }
}

function journalResult(candidate: RunCandidate, journal: JournalDigest): JournalEvent | undefined {
  switch (candidate.role) {
    case 'verify':
      return journal.taskResult.get(`verify.result\u0000${key(candidate.taskId, candidate.attempt)}`)
    case 'coach':
      return journal.taskResult.get(`coach.result\u0000${key(candidate.taskId, candidate.attempt)}`)
    case 'sizing':
      return journal.taskResult.get(`sizing.result\u0000${candidate.taskId}`)
    case 'testfix':
      return journal.taskResult.get(`testfix.result\u0000${key(candidate.taskId, candidate.record)}`)
    case 'plan':
    case 'manager':
    case 'audit':
    case 'canary':
      return journal.recordResult.get(`${candidate.role}.result\u0000${candidate.record}`)
    default:
      return undefined
  }
}

/** The outcome code a journal result event carries. */
function outcomeOf(event: JournalEvent | undefined): string | null {
  if (event === undefined) return null
  if (event.type === 'canary.result') return event.passed === true ? 'passed' : event.passed === false ? 'failed' : null
  return str(event.decision) ?? str(event.result) ?? str(event.state) ?? str(event.verdict)
}

function endingOf(value: unknown): AgentRun['ended'] {
  return value === 'normal' || value === 'abnormal' || value === 'killed' ? value : null
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}
