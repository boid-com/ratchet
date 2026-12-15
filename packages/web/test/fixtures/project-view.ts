/**
 * Builders of valid wire entities for component and store tests. Each takes overrides; defaults describe a
 * small project in operate mode with nothing running.
 */
import type {
  Activity,
  Alert,
  Project,
  ProjectListItem,
  ProjectView,
  Question,
  RunHealth,
  RunState,
  Supervisor,
  TaskSummary,
  WaitingCommand,
} from '@ratchet-ui/shared'

export const T0 = Date.UTC(2026, 10, 19, 1, 0, 0)
export const iso = (msFromT0: number) => new Date(T0 + msFromT0).toISOString()
const MIN = 60_000

export function project(over: Partial<Project> = {}): Project {
  return {
    id: 'demo-site-1a2b3c4d',
    name: 'demo-site',
    repo: '/home/operator/.cache/ratchet-ui/sandboxes/demo-site',
    stateDir: '/home/operator/.cache/ratchet-ui/sandboxes/demo-site/.ratchet',
    workRoot: null,
    mode: 'operate',
    ratchet: { cli: null, schedule: null },
    scheduleUnit: null,
    addedAt: iso(-60 * MIN),
    ...over,
  }
}

export function supervisor(over: Partial<Supervisor> = {}): Supervisor {
  return {
    tick: 12,
    integration: 'abc1234',
    halted: null,
    paused: null,
    holds: [],
    notices: [],
    budget: { day: '2026-11-19', calls: 3, usd: 1.5, maxCalls: 240, maxUsd: 150 },
    lock: null,
    lastCycle: { tick: 12, startedAt: iso(-2 * MIN), endedAt: iso(-2 * MIN + 500), ending: 'idle' },
    schedule: null,
    suite: null,
    manager: null,
    release: null,
    asOfSeq: 100,
    ...over,
  }
}

export function runState(over: Partial<RunState> = {}): RunState {
  return { state: 'idle', idleReason: null, since: iso(-5 * MIN), detail: null, agents: 0, ...over }
}

export function task(over: Partial<TaskSummary> & { id: string }): TaskSummary {
  return {
    title: `Task ${over.id}`,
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
    createdAt: iso(-30 * MIN),
    updatedAt: iso(-10 * MIN),
    problem: null,
    ...over,
  }
}

export function question(over: Partial<Question> & { id: string }): Question {
  return {
    kind: 'task-blocked',
    taskId: null,
    question: 'The task names a test driver that does not exist. Should it be rewritten?',
    recommendation: 'Withdraw the task and let the planner write it again.',
    status: 'open',
    answer: null,
    createdAt: iso(-34 * MIN),
    resolvedAt: null,
    lane: 'operator',
    summary: 'A task needs a decision.',
    active: true,
    resolvedBy: null,
    ...over,
  } as Question
}

export function activity(over: Partial<Activity> & { id: string }): Activity {
  return {
    kind: 'worker',
    taskId: null,
    attempt: null,
    runner: 'local',
    where: 'runner-01',
    startedAt: iso(-4 * MIN),
    detail: null,
    runnerKind: 'local',
    limitSeconds: 3600,
    ...over,
  } as Activity
}

export function waiting(over: Partial<WaitingCommand> & { pid: number }): WaitingCommand {
  return { pidStartedAt: null, command: 'decide', since: iso(-3 * MIN), ...over } as WaitingCommand
}

export function alert(over: Partial<Alert> & { id: string }): Alert {
  return {
    kind: 'question-for-you',
    lane: 'you',
    since: iso(-1 * MIN),
    taskId: null,
    questionId: null,
    detail: null,
    ...over,
  }
}

export function health(over: Partial<RunHealth> = {}): RunHealth {
  const window = {
    localBusyShare: 0.52,
    attempts: 20,
    accepted: 7,
    acceptRate: 0.35,
    falseDoneRate: 0.57,
    triesPerAccepted: 2.9,
    stoppedForPersonMs: 12 * MIN,
    stoppedForPersonShare: 0.008,
  }
  return {
    last24h: window,
    allTime: { ...window, attempts: 146, accepted: 50 },
    frontierToday: {
      calls: 154,
      usd: 109.82,
      maxCalls: 240,
      maxUsd: 150,
      usdPerHour: 6.1,
      pricing: { priced: 'cloud', notCloud: [] },
    },
    suite: { state: 'passing', since: iso(-90 * MIN), lastRunAt: iso(-20 * MIN) },
    ...over,
  }
}

export function view(over: Partial<ProjectView> = {}): ProjectView {
  return {
    project: project(),
    supervisor: supervisor(),
    runState: runState(),
    tasks: [],
    questions: [],
    activities: [],
    waiting: [],
    runOrder: { entries: [] },
    alerts: [],
    health: null,
    ...over,
  }
}

export function listItem(over: Partial<ProjectListItem> = {}): ProjectListItem {
  return {
    project: project(),
    runState: runState(),
    questionsForYou: 0,
    technicalIssues: 0,
    lastAcceptedAt: null,
    problem: null,
    ...over,
  }
}
