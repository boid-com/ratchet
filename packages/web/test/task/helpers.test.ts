import type { Attempt, JournalEvent, TaskView } from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import { briefChanges, briefSections, diffLines } from '../../src/routes/task/brief.ts'
import { parsePatch } from '../../src/routes/task/patch.ts'
import { readGate, readVerdict } from '../../src/routes/task/result.ts'
import { taskTimeline } from '../../src/routes/task/timeline.ts'
import { selectedTry, tryLive, tryWords } from '../../src/routes/task/tries.ts'

const attempt = (overrides: Partial<Attempt>): Attempt => ({
  n: 1,
  tier: 0,
  runner: 'local',
  base: null,
  contractBase: null,
  startedAt: '2026-11-18T10:00:00.000Z',
  endedAt: '2026-11-18T10:09:00.000Z',
  ended: 'normal',
  killReason: null,
  claimedDone: true,
  outcome: 'verify-fail',
  cause: null,
  commit: null,
  tree: null,
  feedback: null,
  evidence: null,
  coaching: null,
  reverted: null,
  steered: false,
  running: false,
  failureClass: 'product',
  ms: 540_000,
  toolCalls: 41,
  outputTokens: null,
  files: [],
  step: null,
  ...overrides,
})

describe('try words (TSK-2)', () => {
  it('says runner, duration, tool calls, outcome and failure class', () => {
    const words = tryWords(attempt({ n: 3 }), null, Date.parse('2026-11-18T11:00:00Z'))
    expect(words.title).toBe('Try 3')
    expect(words.facts).toEqual(['local', '9 min', '41 tool calls'])
    expect(words.outcome).toMatch(/^An independent review found a case the change gets wrong/)
    expect(words.tone).toBe('bad')
    expect(words.failureClass).not.toBeNull()
  })

  it('a running try says what it is doing and how long it has run', () => {
    const words = tryWords(
      attempt({ running: true, outcome: null, ms: null, endedAt: null, step: 'worker', failureClass: null }),
      null,
      Date.parse('2026-11-18T10:02:30Z'),
    )
    expect(words.tone).toBe('run')
    expect(words.facts).toContain('2 min 30 s')
  })

  it('a try Ratchet lists as running whose worker no live supervisor runs says it is not running (lane R review)', () => {
    const stalled = { status: 'unknown', endedAt: '2026-11-18T10:14:00.000Z' } as Parameters<typeof tryWords>[1]
    const try4 = attempt({ running: true, outcome: null, endedAt: null, ms: null })
    const words = tryWords(try4, stalled, Date.parse('2026-11-18T12:00:00Z'))
    expect(words).toMatchObject({ outcome: 'Not running: the supervisor stopped answering', tone: 'warn' })
    // How long it took is not known; when it started is (task-page-calls-a-dead-try-running, lane Q round 6).
    expect(words.facts.some((fact) => /^started 2 h( 0 min)? ago$/.test(fact))).toBe(true)
    expect(words.facts.some((fact) => /^\d+ (h|min)/.test(fact))).toBe(false)
    expect(tryLive(try4, stalled)).toBe(false)
    expect(tryLive(try4, null)).toBe(true)
    // A finished worker of a try that is being checked is not a stalled try.
    const checked = { status: 'finished', endedAt: '2026-11-18T10:14:00.000Z' } as Parameters<typeof tryWords>[1]
    expect(tryLive(attempt({ running: true, outcome: null, step: 'check' }), checked)).toBe(true)
    expect(tryWords(attempt({ running: true, outcome: null, step: 'check' }), checked, Date.now()).outcome).not.toMatch(
      /stopped answering/,
    )
  })

  it('opens the asked try, else the running one, else the newest', () => {
    const tries = [attempt({ n: 1 }), attempt({ n: 2, running: true }), attempt({ n: 3 })]
    expect(selectedTry(tries, 1)?.n).toBe(1)
    expect(selectedTry(tries, 9)?.n).toBe(2)
    expect(selectedTry([attempt({ n: 1 }), attempt({ n: 2 })], null)?.n).toBe(2)
  })
})

describe('brief sections and changes (TSK-5)', () => {
  const before = '# Worker brief\nIntro\n## Task\nDo X.\n## Feedback\nNone yet.\n## Lessons\nL1\n'
  const after =
    '# Worker brief\nIntro\n## Task\nDo X.\n## Feedback\nTry 1 failed: case A.\nKeep B.\n## Lessons\nL1\n## Guidance from the operator\nUse the base class.\n'

  it('splits at headings, not at # inside code', () => {
    const sections = briefSections('# A\none\n```\n# not a heading\n```\n## B\ntwo')
    expect(sections.map((s) => s.title)).toEqual(['A', 'B'])
    expect(sections[0]?.body).toContain('# not a heading')
  })

  it('shows only what changed: a changed and a new section, not the unchanged ones', () => {
    const changes = briefChanges(before, after)
    expect(changes.map((c) => [c.title, c.kind])).toEqual([
      ['Feedback', 'changed'],
      ['Guidance from the operator', 'added'],
    ])
    expect(changes[0]?.lines).toEqual([
      { kind: 'removed', text: 'None yet.' },
      { kind: 'added', text: 'Try 1 failed: case A.' },
      { kind: 'added', text: 'Keep B.' },
    ])
    expect(briefChanges(before, before)).toEqual([])
  })

  it('keeps two lines of context around a change', () => {
    const a = ['1', '2', '3', '4', '5', '6', '7'].join('\n')
    const b = ['1', '2', '3', 'four', '5', '6', '7'].join('\n')
    expect(diffLines(a, b).map((l) => l.text)).toEqual(['2', '3', '4', 'four', '5', '6'])
  })
})

describe('unified diff (TSK-4)', () => {
  it('reads files, statuses, hunks and line numbers', () => {
    const files = parsePatch(
      [
        'diff --git a/src/add.mjs b/src/add.mjs',
        'index 1..2 100644',
        '--- a/src/add.mjs',
        '+++ b/src/add.mjs',
        '@@ -1,3 +1,3 @@',
        ' export function add(a, b) {',
        '-  return a - b',
        '+  return a + b',
        ' }',
        'diff --git a/new.txt b/new.txt',
        'new file mode 100644',
        '@@ -0,0 +1 @@',
        '+hello',
        '\\ No newline at end of file',
      ].join('\n'),
    )
    expect(files.map((f) => [f.path, f.status, f.added, f.removed])).toEqual([
      ['src/add.mjs', 'modified', 1, 1],
      ['new.txt', 'added', 1, 0],
    ])
    expect(files[0]?.hunks[0]?.lines.map((l) => [l.kind, l.old, l.new])).toEqual([
      ['context', 1, 1],
      ['removed', 2, null],
      ['added', null, 2],
      ['context', 3, 3],
    ])
    expect(files[1]?.hunks[0]?.lines.at(-1)?.kind).toBe('note')
  })
})

describe('result records (TSK-4)', () => {
  it('reads a verdict with its counterexample, statement index and output file', () => {
    const verdict = readVerdict({
      decision: 'verify-fail',
      counterexamples: [
        {
          title: 'Next leaves Desert frozen',
          acceptance: 2,
          classification: 'reproduced',
          violations: ['RATCHET-VIOLATION: x'],
          output: 'counterexample-1.out',
          checkId: 'V1',
        },
      ],
      ambiguities: ['unclear'],
      extraChecks: ['V1'],
    })
    expect(verdict?.counterexamples[0]).toMatchObject({ acceptance: 2, output: 'counterexample-1.out', checkId: 'V1' })
    expect(readVerdict('not a record')).toBeNull()
  })

  it('reads a gate receipt leniently', () => {
    const gate = readGate({
      result: 'pass',
      check: { state: 'pass', exitCode: 0, ms: 5040 },
      extraChecks: [{ id: 'V1', origin: 'verifier', state: 'pass' }, 'odd'],
    })
    expect(gate?.check?.id).toBe('check')
    expect(gate?.extraChecks.map((c) => c.id)).toEqual(['V1'])
  })
})

describe("the gate's reason (TSK-4, lane R's audit)", () => {
  it("keeps Ratchet's sentence without the result code it starts with", () => {
    const gate = readGate({
      result: 'too-large',
      detail: 'too-large: the change touches 13 files (limit 45) and 1606 added plus deleted lines (limit 1600).',
    })
    expect(gate?.detail).toBe('The change touches 13 files (limit 45) and 1606 added plus deleted lines (limit 1600).')
    expect(readGate({ result: 'pass' })?.detail).toBeNull()
  })
})

describe('task timeline (TSK-7)', () => {
  it('puts questions, rulings, operator actions, status changes and try ends in time order', () => {
    const view = {
      task: { id: 'T1' },
      attempts: [],
      questions: [
        {
          id: 'E1',
          kind: 'blocked-report',
          question: 'Which key?',
          summary: 'The worker asks which key pauses.',
          recommendation: null,
          status: 'resolved',
          answer: 'Escape.',
          createdAt: '2026-11-18T10:05:00Z',
          resolvedAt: '2026-11-18T10:30:00Z',
          resolvedBy: 'ui:owner',
        },
      ],
    } as unknown as TaskView
    const journal = [
      {
        seq: 1,
        ts: '2026-11-18T10:00:00Z',
        type: 'task.status',
        taskId: 'T1',
        from: 'ready',
        to: 'running',
        reason: '',
      },
      { seq: 2, ts: '2026-11-18T10:10:00Z', type: 'attempt.end', taskId: 'T1', attempt: 1, outcome: 'blocked-report' },
      { seq: 3, ts: '2026-11-18T10:31:00Z', type: 'human.action', action: 'task.retry', taskId: 'T1' },
      { seq: 4, ts: '2026-11-18T10:32:00Z', type: 'human.action', action: 'task.retry', taskId: 'T9' },
    ] as JournalEvent[]
    const items = taskTimeline(view, journal)
    expect(items.map((item) => item.kind)).toEqual(['status', 'question', 'try', 'ruling', 'action'])
    expect(items.find((item) => item.kind === 'ruling')).toMatchObject({ text: 'Answered: Escape.', by: 'ui:owner' })
    expect(items.at(-1)?.text).toBe('Asked for another try')
  })

  it('lists what happened first first: a new task was added, then waits (same minute, Ratchet journals the add last)', () => {
    // The demo sandbox's journal for a task added through the CLI (19 Nov).
    const journal = [
      { ts: '2026-11-18T21:24:45.023Z', seq: 4, type: 'task.created', taskId: 'hero', origin: 'human' },
      { ts: '2026-11-18T21:24:45.104Z', seq: 5, type: 'task.contract', taskId: 'hero', result: 'admitted' },
      {
        ts: '2026-11-18T21:24:45.111Z',
        seq: 6,
        type: 'task.status',
        taskId: 'hero',
        from: 'proposed',
        to: 'ready',
        reason: 'admitted',
      },
      { ts: '2026-11-18T21:24:45.113Z', seq: 7, type: 'human.action', action: 'task.add', taskIds: ['hero'] },
    ] as JournalEvent[]
    const view = { task: { id: 'hero' }, questions: [] } as unknown as TaskView
    const items = taskTimeline(view, journal)
    expect(items.map((item) => item.text)).toEqual(['Added the task', 'Now waiting to start'])
    expect(items[0]?.at).toBe('2026-11-18T21:24:45.023Z')
  })

  it('an add whose creation and admission share a millisecond still comes first', () => {
    const at = '2026-11-18T21:24:45.023Z'
    const journal = [
      { ts: at, seq: 4, type: 'task.created', taskId: 'hero', origin: 'human' },
      { ts: at, seq: 6, type: 'task.status', taskId: 'hero', from: 'proposed', to: 'ready', reason: 'admitted' },
      { ts: '2026-11-18T21:24:45.113Z', seq: 7, type: 'human.action', action: 'task.add', taskIds: ['hero'] },
    ] as JournalEvent[]
    const view = { task: { id: 'hero' }, questions: [] } as unknown as TaskView
    expect(taskTimeline(view, journal).map((item) => item.text)).toEqual(['Added the task', 'Now waiting to start'])
  })

  it('orders events of the same moment by the journal, whatever order their pages came in', () => {
    const at = '2026-11-18T10:40:00Z'
    const journal = [
      { seq: 10, ts: at, type: 'attempt.end', taskId: 'T1', attempt: 1, outcome: 'pass' },
      { seq: 9, ts: at, type: 'task.status', taskId: 'T1', to: 'verifying' },
    ] as JournalEvent[]
    const view = { task: { id: 'T1' }, questions: [] } as unknown as TaskView
    expect(taskTimeline(view, journal).map((item) => item.kind)).toEqual(['status', 'try'])
  })

  it('never shows an operator action by its command name: a cancelled try, a release', () => {
    const journal = ['task.cancel', 'task.release'].map(
      (action, i) =>
        ({ seq: 10 + i, ts: '2026-11-18T10:40:00Z', type: 'human.action', action, taskId: 'T1' }) as JournalEvent,
    )
    const view = { task: { id: 'T1' }, attempts: [], questions: [] } as unknown as TaskView
    const texts = taskTimeline(view, journal)
      .filter((item) => item.kind === 'action')
      .map((item) => item.text)
    expect(texts).toEqual(['Stopped the try by hand', 'Released a held task'])
  })

  it('shows one line per guidance message: its own event, not also the generic operator action', () => {
    const view = { task: { id: 'T1' }, questions: [] } as unknown as TaskView
    const journal = [
      {
        seq: 1,
        ts: '2026-11-18T10:00:00Z',
        type: 'task.told',
        taskId: 'T1',
        guidanceId: 'G1',
        live: false,
        chars: 40,
        by: 'ui:owner',
      },
      {
        seq: 2,
        ts: '2026-11-18T10:00:00Z',
        type: 'human.action',
        action: 'task.tell',
        taskId: 'T1',
        guidanceId: 'G1',
        by: 'ui:owner',
      },
      {
        seq: 3,
        ts: '2026-11-18T10:01:00Z',
        type: 'guidance.cleared',
        taskId: 'T1',
        guidanceIds: ['G1'],
        by: 'ui:owner',
      },
      {
        seq: 4,
        ts: '2026-11-18T10:01:00Z',
        type: 'human.action',
        action: 'task.tell.clear',
        taskId: 'T1',
        by: 'ui:owner',
      },
    ] as JournalEvent[]
    expect(taskTimeline(view, journal).map((item) => item.text)).toEqual([
      'Guidance sent for the next try',
      'Guidance withdrawn',
    ])
  })
})

describe('brief changes keep literal blank lines and bounded context', () => {
  it('treats an added trailing newline in the brief as a real blank line', () => {
    expect(diffLines('x', 'x\n')).toEqual([
      { kind: 'same', text: 'x' },
      { kind: 'added', text: '' },
    ])
  })
  it('omits unchanged lines when the texts match', () => {
    expect(diffLines('same', 'same')).toEqual([])
  })
})
