import { describe, expect, it } from 'vitest'
import { buildRuns, type RunFacts } from '../../src/runs/build.ts'
import { readRunConfig } from '../../src/runs/config.ts'
import type { RunCandidate } from '../../src/runs/scan.ts'

/** Run-index facts in memory: the scan's candidates and a live supervisor's activities (WP C2.2). */
const config = readRunConfig({
  roles: { worker: ['cx'], planner: 'judge', verifier: 'judge' },
  runners: {
    judge: { preset: 'command', format: 'text', argv: ['/x/codex', 'exec'] },
    cx: { preset: 'command', format: 'text', argv: ['/x/codex', 'exec'] },
  },
})
const file = (path: string, size = 100) => ({ path, size, mtimeMs: 1000 })
const codexHead = { source: 'codex-exec-text', sessionId: 's', cwd: '/w', model: 'gpt', noReasoning: true } as const

function candidate(fields: Partial<RunCandidate> & Pick<RunCandidate, 'role' | 'dir'>): RunCandidate {
  return {
    purpose: fields.role,
    taskId: null,
    attempt: null,
    record: null,
    variant: null,
    prompt: file(`${fields.dir}/p`),
    out: file(`${fields.dir}/o`, 0),
    err: file(`${fields.dir}/e`),
    head: codexHead,
    tokensUsed: null,
    result: null,
    ...fields,
  }
}

function facts(
  candidates: RunCandidate[],
  activities: RunFacts['activities'],
  supervisorAlive = activities.length > 0,
): RunFacts {
  return {
    project: 'p',
    config,
    sessionLogs: new Map(),
    tasks: [],
    journal: [],
    candidates,
    activities,
    supervisorAlive,
    guided: [],
  }
}

const statuses = (built: ReturnType<typeof buildRuns>) =>
  Object.fromEntries(built.runs.map((run) => [run.id, run.status]))

describe('which run is running (r-run-index-and-parsers-pass-1 item 2)', () => {
  it('a split names the task, and the planner run it starts is the project-level plans/<n>', () => {
    const built = buildRuns(
      facts([candidate({ role: 'plan', record: 7, dir: '/s/plans/7' })], [
        { id: 'a1', kind: 'split', taskId: 'T1', attempt: null },
      ] as RunFacts['activities']),
    )
    expect(Object.values(statuses(built))).toEqual(['running'])
  })

  it("the reviewer of try 2 is running, not the old test-fix review of the task's try 0", () => {
    const built = buildRuns(
      facts(
        [
          candidate({ role: 'verify', taskId: 'T1', attempt: 2, dir: '/s/evidence/T1/2' }),
          candidate({ role: 'testfix-review', taskId: 'T1', attempt: 0, record: 1, dir: '/s/evidence/T1/0/testfix-1' }),
        ],
        [{ id: 'a1', kind: 'verify', taskId: 'T1', attempt: 2 }] as RunFacts['activities'],
      ),
    )
    const running = built.runs.filter((run) => run.status === 'running')
    expect(running.map((run) => run.role)).toEqual(['verify'])
    expect(running[0]?.attempt).toBe(2)
  })
})

describe("a worker's state while its try goes on (task-page-calls-a-dead-try-running)", () => {
  const worker = () =>
    candidate({ role: 'worker', taskId: 'T1', attempt: 2, dir: '/s/evidence/T1/2', out: file('/o', 500) })

  it("running while Ratchet checks that the task is still to do, before the worker's brief (C5.2 under load)", () => {
    // The gate's failed C5.2: activity.json read while the re-admission check ran, the files scanned a moment
    // later, when the worker had its brief and its first output. The worker had not run, let alone finished.
    const briefAt = Date.parse('2026-11-19T08:22:20.400Z')
    const starting = { ...worker(), prompt: { path: '/s/evidence/T1/2/brief.md', size: 900, mtimeMs: briefAt } }
    const readmission = { id: 'a1', kind: 'check', taskId: 'T1', attempt: 2, startedAt: '2026-11-19T08:22:20.300Z' }
    const before = buildRuns(facts([starting], [readmission] as RunFacts['activities']))
    expect(before.runs[0]?.status).toBe('running')
    // The check after the worker's run is still "after the worker".
    const after = buildRuns(
      facts([starting], [{ ...readmission, startedAt: '2026-11-19T08:22:46.000Z' }] as RunFacts['activities']),
    )
    expect(after.runs[0]?.status).toBe('finished')
  })

  it('finished while a live supervisor checks the try; unknown when no live supervisor names it', () => {
    const checking = buildRuns(
      facts([worker()], [{ id: 'a1', kind: 'check', taskId: 'T1', attempt: 2 }] as RunFacts['activities']),
    )
    expect(checking.runs[0]).toMatchObject({ status: 'finished', outcome: null })
    const working = buildRuns(
      facts([worker()], [{ id: 'a1', kind: 'worker', taskId: 'T1', attempt: 2 }] as RunFacts['activities']),
    )
    expect(working.runs[0]?.status).toBe('running')
    const abandoned = buildRuns(facts([worker()], []))
    expect(abandoned.runs[0]?.status).toBe('unknown')
    // Between two steps a live supervisor names no activity for a moment: its try is still its own.
    const between = buildRuns(facts([worker()], [], true))
    expect(between.runs[0]?.status).toBe('running')
    // Setting up comes before the worker: it is about to run, not finished.
    const setup = buildRuns(
      facts([worker()], [{ id: 'a1', kind: 'setup', taskId: 'T1', attempt: 2 }] as RunFacts['activities']),
    )
    expect(setup.runs[0]?.status).toBe('running')
  })
})

describe("a finished worker's span (r-lane-c-pass-4 item 3)", () => {
  it("is Ratchet's measured run time from its start, not the whole try with its check and review", () => {
    const worker = candidate({
      role: 'worker',
      taskId: 'T1',
      attempt: 1,
      dir: '/s/evidence/T1/1',
      out: file('/o', 500),
    })
    const built = buildRuns({
      ...facts([worker], []),
      journal: [
        { seq: 1, ts: '2026-11-18T10:00:00.000Z', type: 'attempt.start', taskId: 'T1', attempt: 1 },
        {
          seq: 2,
          ts: '2026-11-18T10:30:00.000Z',
          type: 'attempt.end',
          taskId: 'T1',
          attempt: 1,
          ms: 600_000,
          outcome: 'accepted',
        },
      ] as RunFacts['journal'],
    })
    expect(built.runs[0]).toMatchObject({
      status: 'finished',
      startedAt: '2026-11-18T10:00:00.000Z',
      endedAt: '2026-11-18T10:10:00.000Z',
    })
  })
})

describe("a Codex worker's transcript (item 7)", () => {
  it('is its stderr log; its stdout holds only the final message', () => {
    const built = buildRuns(
      facts(
        [
          candidate({
            role: 'worker',
            taskId: 'T1',
            attempt: 1,
            dir: '/s/evidence/T1/1',
            out: file('/s/evidence/T1/1/worker.out', 241),
            err: file('/s/evidence/T1/1/worker.err', 133_000),
          }),
        ],
        [],
      ),
    )
    const sources = built.runs[0]?.sources.map((source) => [source.kind, source.path.split('/').pop(), source.primary])
    expect(sources).toEqual([
      ['codex-exec-text', 'worker.err', true],
      ['plain-text', 'worker.out', false],
    ])
  })
})
