/** Operator-facing labels for holds, causes, recovery and waiting. */
import type {
  BoardColumn,
  HoldKind,
  NoticeKind,
  PENDING_REQUEST_STATES,
  RemedyAction,
  RemedyNote,
  RunStateCode,
  StandingActor,
  StandingCause,
  StandingKind,
  TaskStatus,
} from './entities/core.ts'

/** What stops new work, by hold kind (`progress.mjs` STOP_WORDS). */
export const HOLD_WORDS: Readonly<Record<HoldKind, string>> = {
  'review-queue': 'the operator review queue is full',
  escalations: 'the operator issue queue is full',
  'no-progress': 'too many tries failed in a row; see what failed, then resume',
  audit: 'the review found a serious problem; answer its question',
  'integration-checked-out': 'the branch with the finished work is checked out in one of your worktrees',
  baseline: "the project's own tests fail on the current version; ratchet checks again by itself",
  infra: 'the worker program does not start; ratchet checks again by itself',
  verification: 'finished work waits for its review; ratchet continues by itself',
  'goal-met': 'the goal is met',
  unknown: 'new work is stopped for a reason ratchet did not name',
}

/** What a notice is about (`progress.mjs` NOTICE_WORDS). Nothing is stopped by any of them. */
export const NOTICE_WORDS: Readonly<Record<NoticeKind, string>> = {
  'review-queue': 'finished work waits for you to look at it',
  escalations: 'several technical issues are open for the run operator',
  'no-progress': 'many tries in a row failed; tasks that have not failed go first',
  'goal-edited': 'GOAL.md was changed and waits for approval; work goes on under the approved goal',
  'paused-long': 'the run has been paused for a long time and nobody has resumed it',
  'dispatch-skipped': 'some ready tasks will not start as they stand; they no longer fit the approved specification',
  planning: 'no new tasks are being planned; the notice says why and what lifts it',
  'frontier-budget': "the day's budget for the frontier model is spent; some work waits until it renews",
  unknown: 'something you may want to know about; nothing is stopped',
}

/** A task's state, in plain words. */
export const TASK_STATUS_WORDS: Readonly<Record<TaskStatus, string>> = {
  proposed: 'proposed, waiting for approval',
  rejected: 'not admitted: its check could not be used',
  ready: 'waiting to start',
  running: 'being worked on',
  gated: 'passed its check; waiting for the independent review',
  accepted: 'finished; waiting for your look',
  merged: 'done',
  blocked: 'blocked until someone acts on it',
  failed: 'failed every try',
  satisfied: 'already done before any change',
  superseded: 'withdrawn',
  unknown: 'in a state this interface does not know',
}

/** Board column headings (WRK-3). */
export const BOARD_COLUMN_WORDS: Readonly<Record<BoardColumn, string>> = {
  proposed: 'Proposed',
  ready: 'Ready',
  running: 'Running',
  'in-review': 'In review',
  'for-your-look': 'Waiting for your look',
  done: 'Done',
  blocked: 'Blocked or failed',
  withdrawn: 'Withdrawn',
}

/** The run state in a word or two (the header's first words). */
export const RUN_STATE_WORDS: Readonly<Record<RunStateCode, string>> = {
  working: 'Working',
  idle: 'Idle',
  paused: 'Paused',
  stopped: 'Stopped',
  held: 'Held',
  stuck: 'Looks stuck',
  'not-scheduled': 'Not scheduled',
}

/**
 * RS-1: what stands in a run's way, in a word or two: the state word of the project list row, the page title
 * and the first line of Now (docs/briefs/RUN-STATES-BRIEF.md section 2).
 */
export const STANDING_WORDS: Readonly<Record<StandingKind, string>> = {
  halted: 'Stopped',
  stalled: 'Stalled',
  paused: 'Paused',
  stuck: 'Looks stuck',
  'not-scheduled': 'Not scheduled',
  held: 'New work held',
  'budget-spent': 'Budget spent',
  'planning-refused': 'Planning refused',
  'goal-claimed': 'Goal claimed',
}

/**
 * Ruling 39: what a question the run stands on holds up, on its card at the top of Needs you, after the
 * standing's word and since when. The kinds that stop planning only say that the rest goes on.
 */
export const STANDING_HOLDS_UP_WORDS: Readonly<Record<StandingKind, string>> = {
  halted: 'The whole run waits on this question: nothing moves until it is dealt with.',
  stalled: 'The run waits on this question: nothing moves while it is open.',
  paused: 'The run waits on this question.',
  stuck: 'The run waits on this question: nothing moves while it is open.',
  'not-scheduled': 'The run waits on this question.',
  held: 'New work waits on this question: no new try starts until it is dealt with; tries already running go on.',
  'budget-spent': 'The run waits on this question.',
  'planning-refused': 'Automatic planning waits on this answer; the tasks already planned go on.',
  'goal-claimed': 'Automatic planning waits on this answer; the tasks already planned go on.',
}

/** RS-1: why it stands, in one plain sentence (a hold's cause is its hold kind). */
export const STANDING_CAUSE_WORDS: Readonly<Record<StandingCause, string>> = {
  'outside-edit': 'files or branches that only Ratchet writes were changed outside it, so it stopped all work',
  'crash-loop': 'the supervisor was killed three cycles in a row, so it stopped all work',
  'internal-error': 'Ratchet failed with an internal error three cycles in a row, so it stopped all work',
  person: 'a person stopped it',
  halt: 'Ratchet stopped all work',
  stall: 'nothing has moved for a while, though tasks are ready',
  'dead-holder': 'the supervisor keeps the lock but shows no sign of life',
  'no-cycles': 'no cycle has started for a while: the schedule is not running',
  budget: "today's budget for cloud models is spent",
  'plan-refused': 'the plans Ratchet made were refused, so planning stands',
  'goal-claim': 'the planner says the goal is met',
  foreign: "the project's tests fail because of work no task made",
  'review-queue': 'too much finished work waits for a look',
  escalations: 'too many technical issues are open',
  'no-progress': 'too many tries failed in a row',
  audit: 'the review found a serious problem',
  'goal-met': 'the goal is met',
  verification: 'finished work waits for its independent review',
  baseline: "the project's own tests fail on the current version",
  infra: 'the worker program does not start',
  'integration-checked-out': 'the branch with the finished work is checked out in a worktree',
}

/** RS-1: one step of what ends it, as a plain instruction (the command itself is shown beside it). */
export const REMEDY_WORDS: Readonly<Record<RemedyAction, string>> = {
  trust: 'If the change is right, have Ratchet accept it as it is now',
  unhalt: 'Let the run go on',
  resume: 'Resume the run',
  answer: 'Answer the question',
  'task-contract': "Give a task the commit's test files",
  'task-retry': 'Run the task again once the cause is found',
  'integration-adopt': 'Bring the commit back through the same checks',
  'restore-branch': 'Put the branch back where Ratchet left it',
  restore: 'Put back what was changed outside Ratchet; commits made by hand are kept',
  'trust-unchecked':
    'This release has no command that puts it back: accept it as it is, unchecked, once you have looked and it is right',
  'look-file': 'Look at what changed before you accept it',
  'keep-commits': 'Keep what was put on the branch by hand on a branch of its own',
  'integration-discard': 'If it is not wanted, say so; its branch stays',
  'start-schedule': 'Start the schedule',
  'remove-checkout': 'Switch the checkout that has the branch to another one',
  review: 'Look at the finished work',
  'new-goal': 'To go on, give the run a new goal and approve it',
  look: 'Look at what failed, and change or withdraw tasks if needed',
  'fix-suite': 'Repair the environment, or fix the suite on the main branch',
  'fix-foreign': "Undo or fix that commit's change on the main branch",
  decline: 'If it is not wanted, answer its question',
  sync: 'Bring the main branch’s fix into the run',
  doctor: 'Check the runner and the machine',
  'find-stall': 'Find why no ready task starts',
  pause: 'If the goal is met, pause the run',
  'find-crash': 'Find what kills the supervisor',
  repair: 'Repair Ratchet or the machine',
  wait: 'Nothing to do: it ends by itself',
}

/** RS-CMD: before the steps, the line that names the project's own Ratchet for a terminal. */
export const RATCHET_LINE_WORDS = "In a terminal, first name this project's Ratchet"

/** RS-1: what a remedy step must also say. */
export const REMEDY_NOTE_WORDS: Readonly<Record<RemedyNote, string>> = {
  'trust-takes-state':
    'For state.json this accepts whatever it records, a moved branch included: commits no task made join the run with no check',
  'restore-may-leave': 'If it leaves something, it says what to run next',
  'resumes-by-itself': 'Ratchet checks again every cycle and goes on by itself once this is repaired',
  'no-discard-command': 'This release has no command to say it is not wanted: it waits until it is brought in',
}

/** RS-1: who must act, the owner's fourth question ("It should never get locked like that waiting for a human to ping it"). */
export const STANDING_ACTOR_WORDS: Readonly<Record<StandingActor, string>> = {
  person: 'Waits for a person',
  ratchet: 'Ratchet goes on by itself',
}

/** RS-4 S7: how work no task made came to be kept on a branch of its own (`ForeignWork.how`). */
export const FOREIGN_HOW_WORDS: Readonly<Record<'suite' | 'restored', string>> = {
  suite: 'Taken out because the full test suite failed with it',
  restored: 'Kept when Ratchet put its branch back',
}

/** RS-1 S5, S6: why one task is held while the rest of the run goes on. */
export const TASK_HELD_WORDS: Readonly<Record<'check-missing' | 'crash-loop', string>> = {
  'check-missing': 'held: its test file exists nowhere Ratchet can take it from',
  'crash-loop': 'held: the supervisor was killed each time it ran',
}

/**
 * S10, when no notification is set on a run, in the amended brief's words. Not "nobody is told": the DSH
 * plugin's wake-ups may still tell the owner, and the site cannot see that.
 */
export const NOBODY_TOLD_WORDS = 'Ratchet itself tells nobody when this run stops.'

/** RS-2: the standing on Now, its parts in the order of the owner's test (the brief, section 1). */
export const STANDING_PART_WORDS = {
  since: 'Since',
  why: 'Why',
  ends: 'What ends it',
  who: 'Who acts',
  told: 'Told',
  records: 'What it rests on',
  technical: "Ratchet's own words",
} as const

/**
 * RS-2: a remedy step that a button of the Supervisor panel already does (`run.restart` runs `ratchet
 * unhalt`, `run.resume` runs `ratchet resume`), the button's own label: "where an action exists, link to it".
 */
export const REMEDY_BUTTON_WORDS: Readonly<Partial<Record<RemedyAction, string>>> = {
  unhalt: 'Restart the run',
  resume: 'Resume',
}

export const REMEDY_BUTTON_LEAD = 'Or press'

export const REMEDY_BUTTON_WHERE = 'in the Supervisor panel'

/** RS-2: the "Needs you" statement while something in the run's way waits for a person (not a question of the list). */
export function standingNeedsWords(standingWord: string): string {
  return `${standingWord}, and it waits for a person to act`
}

/**
 * RS-2 S9: a command queued in Ratchet's inbox (FL-1), by its state: the same words as a command sent from this
 * site that is queued there.
 */
export const QUEUED_REQUEST_WORDS: Readonly<Record<(typeof PENDING_REQUEST_STATES)[number], string>> = {
  queued: 'Queued in Ratchet: the running cycle applies it at its next step',
  deferred: 'Queued in Ratchet: it is applied when the try of its task ends',
  applying: 'Being applied by the running cycle',
}

/** RS-2 S8: finished changes that wait for the full test suite (FL-11's batched suite). */
export function suiteWaitWords(changes: number): string {
  return `${changes} finished ${changes === 1 ? 'change waits' : 'changes wait'} for the full test suite`
}

/** RS-2 S8: when that suite runs. */
export const SUITE_WAIT_WHEN_WORDS = {
  running: 'it is running now',
  due: 'it runs at the next cycle',
  at: 'it runs',
  unknown: 'when it runs is not known yet',
} as const

/**
 * Ruling 40: what waits for the owner while the run moves, counted under "Needs you" (counted, not promoted):
 * tasks held for a person to deal with (S5, S6), and work no task made set aside until a person decides (S7).
 */
export function heldForYouWords(tasks: number): string {
  return tasks === 1 ? '1 task is held and waits for you' : `${tasks} tasks are held and wait for you`
}

export function setAsideForYouWords(commits: number): string {
  return commits === 1 ? '1 commit no task made is set aside' : `${commits} commits no task made are set aside`
}

/** Ruling 40: the project list row's count of what waits for the owner, said whole ("1 question and 2 held tasks for you"). */
export function waitingCountWords(waiting: { questions: number; heldTasks: number; setAside: number }): string {
  const counted = (n: number, one: string, many: string) => (n === 0 ? [] : [`${n} ${n === 1 ? one : many}`])
  const parts = [
    ...counted(waiting.questions, 'question', 'questions'),
    ...counted(waiting.heldTasks, 'held task', 'held tasks'),
    ...counted(waiting.setAside, 'set-aside commit', 'set-aside commits'),
  ]
  const said = parts.length <= 1 ? (parts[0] ?? 'nothing') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`
  return `${said} for you`
}

export const SET_ASIDE_LINK_WORDS = 'See it in Review'

export const SET_ASIDE_LINK_PLURAL_WORDS = 'See them in Review'

/** RS-2: the first line of Now when nothing stands in the run's way. */
export const MOVING_WORDS = 'Moving'

/** RS-2: a standing that stops planning only (`PLANNING_ONLY_STANDINGS`): the run itself still moves. */
export const PLANNING_ONLY_WORDS = 'The tasks there are go on; only planning stands.'

/** RS-2 S10: a notification is set on the run. */
export const TOLD_WORDS = {
  set: 'A notification goes out when the run stops',
  last: 'the last one went out',
  none: 'none has gone out yet',
} as const

/** RS-2: how often Ratchet has said that the run stands (`said`), as a count of reports and of skipped cycles. */
export function saidWords(said: { times: number; skippedCycles: number }): string | null {
  const parts: string[] = []
  if (said.times > 0) parts.push(`Ratchet has said so ${said.times === 1 ? 'once' : `${said.times} times`}`)
  if (said.skippedCycles > 0) {
    parts.push(`${said.skippedCycles.toLocaleString('en-US')} ${said.skippedCycles === 1 ? 'cycle' : 'cycles'} skipped`)
  }
  return parts.length === 0 ? null : parts.join('; ')
}

/**
 * RS-1 S2: why a stall stands, in the owner's words, from the records behind it (lane R): the ready tasks, the
 * blocked ones they wait for, and the questions those wait on. "sum waits for add, which waits for your answer
 * (E0001)". Null when the records name no blocked task.
 */
export function stallWhyWords(records: readonly { kind: string; id: string; label: string | null }[]): string | null {
  const ready = records.filter((record) => record.kind === 'task' && record.label === 'ready').map((r) => r.id)
  const blocked = records.filter((record) => record.kind === 'task' && record.label !== 'ready').map((r) => r.id)
  const asked = records.filter((record) => record.kind === 'question').map((r) => r.id)
  if (ready.length === 0 || blocked.length === 0) return null
  const list = (ids: string[]) =>
    ids.length <= 1 ? (ids[0] ?? '') : `${ids.slice(0, -1).join(', ')} and ${ids.at(-1)}`
  const wait = (ids: string[]) => (ids.length === 1 ? 'waits' : 'wait')
  const then =
    asked.length === 0
      ? `${blocked.length === 1 ? 'which is' : 'which are'} blocked`
      : `which ${wait(blocked)} for your answer (${list(asked)})`
  return `${list(ready)} ${wait(ready)} for ${list(blocked)}, ${then}`
}

/**
 * RS-1 S7, held: which work no task made the suite fails on, from the records behind the standing (lane R,
 * RS38-M1): each commit with its subject and author, and that `ratchet trust` took it in unchecked when its record
 * says so. "d21bad8f (mul by hand by Sandbox Human) is not the work of a task; ratchet trust took it in unchecked".
 */
export function foreignWhyWords(records: readonly { kind: string; id: string; label: string | null }[]): string | null {
  const commits = records
    .filter((record) => record.kind === 'commit')
    .map((record) => `${record.id.slice(0, 8)}${record.label === null ? '' : ` (${record.label})`}`)
  if (commits.length === 0) return null
  const one = commits.length === 1
  const list = one ? commits[0] : `${commits.slice(0, -1).join(', ')} and ${commits.at(-1)}`
  const trusted = records.some((record) => record.kind === 'event' && record.label === 'integration.accepted')
  const how = trusted ? `; ratchet trust took ${one ? 'it' : 'them'} in unchecked` : ''
  return `${list} ${one ? 'is' : 'are'} not the work of a task${how}`
}
