/**
 * The status and progress texts ratchet-view gives the DSH operator's conversation (stage 1b): what they say for
 * each run state, what waits for the owner, what is in flight, the suite, and that their own words never use
 * Ratchet's internal terms.
 */
import { describe, expect, it } from 'vitest'
import type { Activity, ProjectView, Question, TaskSummary } from '../src/index.ts'
import {
  durationWords,
  internalTermsIn,
  progressText,
  questionsForYou,
  statusCounts,
  statusText,
} from '../src/index.ts'

const NOW = Date.UTC(2026, 10, 21, 8, 0, 0)
const MIN = 60_000
const ago = (ms: number) => new Date(NOW - ms).toISOString()

function view(over: Partial<ProjectView> = {}): ProjectView {
  return {
    project: {
      id: 'platformer-1a2b',
      name: 'platformer',
      repo: '/tmp/platformer',
      stateDir: '/tmp/platformer/.ratchet',
      workRoot: null,
      mode: 'observe',
      ratchet: { cli: null, schedule: null },
      scheduleUnit: null,
      addedAt: ago(600 * MIN),
    },
    supervisor: {
      tick: 12,
      integration: 'abc1234',
      halted: null,
      paused: null,
      holds: [],
      notices: [],
      budget: { day: '2026-11-21', calls: 0, usd: 0, maxCalls: null, maxUsd: null },
      lock: null,
      lastCycle: null,
      schedule: null,
      suite: null,
      manager: null,
      release: null,
      asOfSeq: 100,
    },
    runState: { state: 'working', idleReason: null, since: ago(40 * MIN), detail: null, agents: 2 },
    tasks: [],
    questions: [],
    activities: [],
    waiting: [],
    runOrder: { entries: [] },
    alerts: [],
    health: null,
    ...over,
  } as ProjectView
}

function task(id: string, over: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id,
    title: `Task ${id}`,
    kind: 'change',
    status: 'ready',
    statusReason: 'admitted',
    priority: 100,
    origin: 'planner',
    element: null,
    requirements: [],
    deps: [],
    replacementTaskId: null,
    flags: [],
    tries: 0,
    latestOutcome: null,
    latestFailureClass: null,
    running: null,
    accepted: null,
    reviewerChecks: 0,
    createdAt: ago(300 * MIN),
    updatedAt: ago(30 * MIN),
    problem: null,
    ...over,
  }
}

function question(id: string, over: Partial<Question> = {}): Question {
  return {
    id,
    kind: 'task-blocked',
    taskId: null,
    question: 'Should the camera test be rewritten?',
    recommendation: null,
    status: 'open',
    answer: null,
    createdAt: ago(125 * MIN),
    resolvedAt: null,
    lane: 'you',
    summary: 'A task needs your decision on its camera test.',
    active: true,
    resolvedBy: null,
    ...over,
  } as Question
}

function activity(id: string, over: Partial<Activity> = {}): Activity {
  return {
    id,
    kind: 'worker',
    taskId: null,
    attempt: null,
    runner: 'local',
    where: 'runner-01',
    startedAt: ago(12 * MIN),
    detail: null,
    runnerKind: 'local',
    limitSeconds: 2400,
    toolCallBudget: null,
    ...over,
  } as Activity
}

describe('durationWords', () => {
  it('says a length of time as the interface does', () => {
    expect(durationWords(20_000)).toBe('under a minute')
    expect(durationWords(12 * MIN)).toBe('12 min')
    expect(durationWords(7 * 60 * MIN + 18 * MIN)).toBe('7 h 18 min')
    expect(durationWords(3 * 24 * 60 * MIN + 2 * 60 * MIN)).toBe('3 d 2 h')
  })
})

describe('statusText: the run now', () => {
  it('a working run: its agents and since when, nothing for the owner, the tries in flight with their step, the suite', () => {
    const text = statusText(
      view({
        tasks: [task('T0137', { title: 'Camera framing', status: 'running' })],
        activities: [
          activity('a1', { taskId: 'T0137', attempt: 4 }),
          activity('a2', { kind: 'plan', startedAt: ago(3 * MIN), limitSeconds: null }),
        ],
        health: {
          suite: { state: 'passing', since: ago(70 * MIN), lastRunAt: ago(20 * MIN) },
        } as ProjectView['health'],
      }),
      NOW,
    )
    expect(text.split('\n')).toEqual([
      'platformer: Working, 2 agents for 40 min.',
      'Nothing waits for you.',
      'In flight: 2 steps.',
      '- T0137 "Camera framing", try 4: writing code, 12 min of 40 min',
      '- planning the next tasks, 3 min',
      'Full test suite: passing for 1 h 10 min, last run 20 min ago.',
    ])
  })

  it('a stopped run says since when, that nothing runs until it is restarted, and the reason Ratchet gave', () => {
    const text = statusText(
      view({
        runState: { state: 'stopped', idleReason: 'stopped', since: ago(5 * MIN), detail: null, agents: 0 },
        supervisor: { ...view().supervisor, halted: { reason: 'integrity: state.json', at: ago(438 * MIN) } },
      }),
      NOW,
    )
    expect(text.split('\n')[0]).toBe(
      'platformer: Stopped for 7 h 18 min: all work was stopped, and nothing runs until someone restarts the run. Reason given: "integrity: state.json".',
    )
    expect(text).toContain('Nothing is in flight.')
  })

  it('a held run names every hold; an idle run its single reason', () => {
    const held = statusText(
      view({
        runState: { state: 'held', idleReason: 'held', since: ago(30 * MIN), detail: null, agents: 0 },
        supervisor: { ...view().supervisor, holds: [{ kind: 'no-progress', reason: null, since: ago(30 * MIN) }] },
      }),
      NOW,
    )
    expect(held.split('\n')[0]).toBe(
      'platformer: Held for 30 min: too many tries failed in a row; see what failed, then resume.',
    )
    const idle = statusText(
      view({
        runState: { state: 'idle', idleReason: 'nothing-eligible', since: ago(12 * MIN), detail: null, agents: 0 },
      }),
      NOW,
    )
    expect(idle.split('\n')[0]).toBe(
      'platformer: Idle for 12 min: nothing can start: every waiting task waits for something.',
    )
  })

  it('lists the open questions for the owner with their age, counts the technical ones, and leaves resolved ones out', () => {
    const text = statusText(
      view({
        questions: [
          question('E0076'),
          question('E0077', { lane: 'operator' }),
          question('E0070', { status: 'resolved' }),
        ],
      }),
      NOW,
    )
    expect(text).toContain(
      'Waits for you: 1 question.\n- E0076 (2 h 5 min ago): A task needs your decision on its camera test.',
    )
    expect(text).toContain('Technical issues for the run operator: 1.')
    expect(text).not.toContain('E0070')
  })

  it('shows at most five lines of a list and counts the rest', () => {
    const many = Array.from({ length: 8 }, (_, n) => question(`E00${n + 10}`))
    const lines = statusText(view({ questions: many }), NOW).split('\n')
    expect(lines.filter((line) => line.startsWith('- E00'))).toHaveLength(5)
    expect(lines).toContain('- and 3 more')
  })

  it('adds notices and the alerts the other lines do not say', () => {
    const text = statusText(
      view({
        supervisor: { ...view().supervisor, notices: [{ kind: 'goal-edited', reason: null, since: null }] },
        alerts: [
          {
            id: 'a',
            kind: 'budget-high',
            lane: 'operator',
            since: ago(MIN),
            taskId: null,
            questionId: null,
            detail: null,
          },
          {
            id: 'b',
            kind: 'question-for-you',
            lane: 'you',
            since: ago(MIN),
            taskId: null,
            questionId: null,
            detail: null,
          },
        ],
      }),
      NOW,
    )
    expect(text).toContain(
      "Also: GOAL.md was changed and waits for approval; work goes on under the approved goal; Cloud spend reached 80 % of today's cap.",
    )
    expect(text).not.toContain('A question for you')
  })

  it('uses none of Ratchet’s internal terms in its own words', () => {
    const states = ['working', 'idle', 'paused', 'stopped', 'held', 'stuck', 'not-scheduled'] as const
    for (const state of states) {
      const text = statusText(
        view({
          runState: {
            state,
            idleReason: state === 'idle' ? 'suite-running' : null,
            since: ago(MIN),
            detail: null,
            agents: 1,
          },
          supervisor: { ...view().supervisor, halted: state === 'stopped' ? { reason: '', at: ago(MIN) } : null },
          activities: [
            activity('a', { kind: 'regression' }),
            activity('b', { kind: 'verify', taskId: 'T1', attempt: 2 }),
          ],
          questions: [question('Q1'), question('Q2', { lane: 'operator' })],
          health: { suite: { state: 'failing', since: ago(MIN), lastRunAt: null } } as ProjectView['health'],
        }),
        NOW,
      )
      expect(internalTermsIn(text), `${state}: ${text}`).toEqual([])
    }
  })
})

describe('progressText: progress toward the goal', () => {
  it('counts done work (withdrawn left out), the last finished, what is being built, next, waiting, and what needs the owner', () => {
    const text = progressText(
      view({
        tasks: [
          task('T1', { status: 'merged', accepted: { commit: 'a', at: ago(300 * MIN) } }),
          task('T2', { status: 'accepted', title: 'Hero animations', accepted: { commit: 'b', at: ago(45 * MIN) } }),
          task('T3', { status: 'running', title: 'Camera framing', running: { n: 3, startedAt: ago(MIN) } }),
          task('T4', { title: 'Parallax' }),
          task('T5'),
          task('T6', { status: 'blocked' }),
          task('T7', { status: 'superseded' }),
        ],
        runOrder: {
          entries: [
            { taskId: 'T5', position: 2, waitsFor: null },
            { taskId: 'T4', position: 1, waitsFor: null },
            { taskId: 'T6', position: null, waitsFor: { kind: 'question', taskIds: [], detail: null } },
            { taskId: 'T8', position: null, waitsFor: { kind: 'dependencies', taskIds: ['T3'], detail: null } },
            { taskId: 'T9', position: null, waitsFor: { kind: 'dependencies', taskIds: ['T3'], detail: null } },
          ],
        },
        questions: [question('E1')],
      }),
      NOW,
    )
    expect(text.split('\n')).toEqual([
      'platformer: 2 of 6 tasks done (1 of them waits for your look).',
      'Last finished: T2 "Hero animations", 45 min ago.',
      'Being built: 1.',
      '- T3 "Camera framing", try 3',
      'Next:',
      '- T4 "Parallax"',
      '- T5 "Task T5"',
      'Waiting: 1 task waits for an answer; 2 tasks wait for other tasks to finish.',
      'Blocked or failed: 1 task.',
      'Needs you: 1 question, 1 finished task to look at.',
    ])
    expect(statusCounts(view({ tasks: [task('A', { status: 'merged' }), task('B', { status: 'rejected' })] }))).toEqual(
      {
        tasks: 1,
        done: 1,
        running: 0,
        questionsForYou: 0,
      },
    )
  })

  it('an empty project needs nothing from the owner', () => {
    expect(progressText(view(), NOW)).toBe('platformer: 0 of 0 tasks done.\nNothing needs you.')
  })
})

describe('questionsForYou: what a follower compares to see a new question', () => {
  it('the open questions for the owner, newest first, with their summary or else their question', () => {
    const list = questionsForYou(
      view({
        questions: [
          question('E1', { createdAt: ago(90 * MIN) }),
          question('E2', { createdAt: ago(5 * MIN), summary: '', kind: 'plan-refused' }),
          question('E3', { lane: 'operator' }),
          question('E4', { status: 'resolved' }),
        ],
      }),
    )
    expect(list).toEqual([
      { id: 'E2', kind: 'plan-refused', summary: 'Should the camera test be rewritten?' },
      { id: 'E1', kind: 'task-blocked', summary: 'A task needs your decision on its camera test.' },
    ])
  })
})
