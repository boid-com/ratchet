import * as v from 'valibot'
import { describe, expect, it } from 'vitest'
import {
  type AgentEvent,
  AgentEventSchema,
  type AgentRun,
  AgentRunSchema,
  eventId,
  internalTermsIn,
  MESSAGE_ORIGIN_WORDS,
  MESSAGE_ORIGINS,
  RUN_OUTCOME_WORDS,
  RUN_ROLE_WORDS,
  RUN_ROLES,
  RUN_STATUS_WORDS,
  RUN_STATUSES,
  RUNTIME_WORDS,
  RUNTIMES,
  RunEventsPageSchema,
  recordRunId,
  SOURCE_KIND_WORDS,
  SOURCE_KINDS,
  SOURCE_LIMIT_WORDS,
  SOURCE_LIMITS,
  sessionRunId,
  statusReasonWords,
  taskRunId,
  workerRunId,
} from '../src/index.ts'

const base = {
  run: 'T0073.a1.worker',
  source: 'dsh-session',
  ts: '2026-11-18T16:00:00.000Z',
  tsObserved: null,
  turn: 1,
  step: 2,
  parentCallId: null,
  truncated: false,
  cut: 0,
  part: 0,
} as const

const run: AgentRun = {
  id: 'T0073.a1.worker',
  project: 'sample-workspace-a1b2c3d4',
  role: 'worker',
  purpose: 'worker',
  taskId: 'T0073',
  attempt: 1,
  record: null,
  variant: null,
  runtime: 'dsh',
  runner: 'local',
  model: 'sample-local-model',
  sessionId: 'session-c79c9540-6676-407b-bc93-3d38e909a7f8',
  cwd: '/home/operator/.cache/ratchet/sample-workspace-a45fd377/scratch/T0073.a1.worker.bbdadee49ae6',
  startedAt: '2026-11-18T16:00:33.000Z',
  endedAt: null,
  limitSeconds: 3600,
  status: 'running',
  ended: null,
  killReason: null,
  outcome: null,
  usage: {
    inputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    outputTokens: null,
    totalTokens: null,
    usd: null,
    toolCalls: 3,
    toolErrors: 0,
    usdEstimated: false,
  },
  steered: false,
  sources: [
    {
      kind: 'dsh-session',
      path: '/home/operator/.dsh-example/sessions/--x--/session-c79c9540/session.v4.jsonl.zstd',
      bytes: 284053,
      modifiedAt: '2026-11-18T16:13:58.000Z',
      primary: true,
      limits: [],
    },
  ],
}

/** One event of every kind, as the parsers produce them. */
const events: AgentEvent[] = [
  {
    ...base,
    id: 'dsh-session:T0073.a1.worker:0',
    seq: 0,
    kind: 'run.start',
    model: null,
    provider: null,
    effort: null,
    sandbox: null,
    approval: null,
    cwd: '/x',
    sessionId: 's',
    version: null,
  },
  {
    ...base,
    id: 'dsh-session:T0073.a1.worker:4',
    seq: 4,
    kind: 'message',
    role: 'user',
    origin: 'brief',
    sourceKind: 'user',
    fixed: 'brief',
    text: '# Worker brief',
    chars: 14,
  },
  { ...base, id: 'e:5', seq: 5, kind: 'reasoning', text: null, hidden: true },
  {
    ...base,
    id: 'e:6',
    seq: 6,
    kind: 'tool.call',
    callId: 'c1',
    name: 'bash',
    input: { command: 'ls' },
    summary: 'ls',
  },
  {
    ...base,
    id: 'e:7',
    seq: 7,
    kind: 'tool.result',
    callId: 'c1',
    name: 'bash',
    isError: true,
    text: 'boom',
    error: { name: 'ToolArgsError', code: 'INVALID_ARGS', reason: null },
    exitCode: null,
    durationMs: null,
    candidates: [],
    lost: false,
  },
  {
    ...base,
    id: 'e:8',
    seq: 8,
    kind: 'usage',
    scope: 'step',
    inputTokens: 36,
    cacheReadTokens: 91307,
    cacheWriteTokens: null,
    outputTokens: 547,
    totalTokens: 91890,
    usd: null,
    model: null,
  },
  { ...base, id: 'e:9', seq: 9, kind: 'phase', name: 'turn.end', reason: 'completed' },
  { ...base, id: 'e:10', seq: 10, kind: 'run.end', reason: 'completed', finalText: 'done', exitCode: 0 },
  { ...base, id: 'e:11', seq: 11, kind: 'todo', items: [{ text: 'read files', status: 'completed' }] },
  {
    ...base,
    id: 'e:12',
    seq: 12,
    kind: 'compaction',
    phase: 'prune',
    text: null,
    prunedSeqs: [31, 42],
    prunedTokens: 900,
  },
  { ...base, id: 'e:13', seq: 13, kind: 'approval', phase: 'asked', callId: 'c2', toolName: 'bash', detail: null },
  { ...base, id: 'e:14', seq: 14, kind: 'meta', name: 'title', detail: 'Desert hazards' },
  { ...base, id: 'e:15', seq: 15, kind: 'error', message: 'not JSON', raw: '{"type":' },
]

describe('runs contract (WP C1)', () => {
  it('accepts a run and one event of every kind', () => {
    expect(v.safeParse(AgentRunSchema, run).success).toBe(true)
    for (const event of events) expect(v.safeParse(AgentEventSchema, event).issues).toBeUndefined()
    const page = v.safeParse(RunEventsPageSchema, { run, events, more: { before: false, after: true } })
    expect(page.success).toBe(true)
  })

  it('is strict on our own wire shapes: an unknown kind or a missing field is refused', () => {
    expect(v.safeParse(AgentEventSchema, { ...events[0], kind: 'telepathy' }).success).toBe(false)
    const { summary: _, ...noSummary } = events[3] as Extract<AgentEvent, { kind: 'tool.call' }>
    expect(v.safeParse(AgentEventSchema, noSummary).success).toBe(false)
    expect(v.safeParse(AgentRunSchema, { ...run, role: 'janitor' }).success).toBe(false)
    expect(v.safeParse(AgentRunSchema, { ...run, usage: { ...run.usage, outputTokens: undefined } }).success).toBe(
      false,
    )
  })

  it('builds run ids that a task id with dashes cannot make ambiguous', () => {
    expect(workerRunId('T0073', 1)).toBe('T0073.a1.worker')
    expect(taskRunId('ROUTE-BEETLE', 2, 'coach')).toBe('ROUTE-BEETLE.a2.coach')
    expect(taskRunId('T0016', 0, 'testfix', 1)).toBe('T0016.a0.testfix.1')
    expect(recordRunId('manager', 24)).toBe('manager.24')
    expect(recordRunId('canary', 2, 'defect')).toBe('canary.2.defect')
    expect(sessionRunId('console', 'session-af67f754')).toBe('console.session-af67f754')
    expect(eventId('dsh-session', 'T0073.a1.worker', 41)).toBe('dsh-session:T0073.a1.worker:41')
    expect(eventId('dsh-session', 'T0073.a1.worker', 41, 2)).toBe('dsh-session:T0073.a1.worker:41.2')
  })
})

describe('run words (RULINGS 10)', () => {
  const tables: [string, readonly string[], Readonly<Record<string, string>>][] = [
    ['roles', RUN_ROLES, RUN_ROLE_WORDS],
    ['runtimes', RUNTIMES, RUNTIME_WORDS],
    ['statuses', RUN_STATUSES, RUN_STATUS_WORDS],
    ['sources', SOURCE_KINDS, SOURCE_KIND_WORDS],
    ['limits', SOURCE_LIMITS, SOURCE_LIMIT_WORDS],
    ['origins', MESSAGE_ORIGINS, MESSAGE_ORIGIN_WORDS],
  ]
  it.each(tables)('%s: every code has words, no stray code, no internal term', (_name, codes, words) => {
    expect(Object.keys(words).sort()).toEqual([...codes].sort())
    for (const word of Object.values(words)) expect(internalTermsIn(word)).toEqual([])
  })
  it('outcome words use no internal term', () => {
    for (const word of Object.values(RUN_OUTCOME_WORDS)) expect(internalTermsIn(word)).toEqual([])
    // Every verdict and result Ratchet's role runs can end with (structured.mjs, planner.mjs) has words.
    const ratchetOutcomes = [
      'pass',
      'fail',
      'continue',
      'replan',
      'escalate',
      'fits',
      'too-large',
      'missing-prerequisites',
    ]
    for (const code of [
      ...ratchetOutcomes,
      'broken-check',
      'check-ok',
      'weakened',
      'admitted',
      'none-admitted',
      'waiting',
    ])
      expect(RUN_OUTCOME_WORDS[code], code).toBeDefined()
  })
})

describe('status reasons in words (lane R review, TSK-1)', () => {
  it('says the reasons Ratchet writes, never its code, and nothing for an unknown one', () => {
    expect(statusReasonWords('reachable-from-main')).toBe('its change is on the main branch')
    expect(statusReasonWords('verify-fail')).toBe('after: an independent review found a case the change gets wrong')
    expect(statusReasonWords('something-new')).toBeNull()
    expect(statusReasonWords('')).toBeNull()
    for (const reason of ['attempt', 'admitted', 'human-ack', 'regression-batch', 'infra-gate', 'verify-held'])
      expect(internalTermsIn(statusReasonWords(reason) ?? '')).toEqual([])
  })
})
