/**
 * A project's status and progress as short text, for a reader with no page in front of them: the DSH operator's
 * conversation on a phone (ratchet-view's `ratchet_status` and `ratchet_progress`, stage 1b). Plain lines and
 * `- ` lists only, so the text reads the same as markdown and as plain text. The words are this package's own
 * (RULINGS 10); a duration is relative, so the text needs no time zone. Pure: the caller passes `now`.
 */
import type { Activity, ProjectView, Question, TaskStatus, TaskSummary } from './entities/core.ts'
import {
  ACTIVITY_WORDS,
  ALERT_WORDS,
  HOLD_WORDS,
  IDLE_REASON_WORDS,
  NOTICE_WORDS,
  RUN_STATE_WORDS,
  WAIT_KIND_WORDS,
} from './words.ts'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
/** At most this many questions in `questionsForYou`, newest first. */
const FOR_YOU_MAX = 20
/** At most this many lines in one list; the rest are counted. */
const LIST_MAX = 5
/** A question's text is cut here. */
const QUESTION_MAX = 160

/** A length of time in words: "under a minute", "12 min", "1 h 5 min", "2 d 3 h". */
export function durationWords(ms: number): string {
  const value = Math.max(0, Number.isFinite(ms) ? ms : 0)
  if (value < MINUTE) return 'under a minute'
  if (value < HOUR) return `${Math.floor(value / MINUTE)} min`
  if (value < 2 * DAY) {
    const hours = Math.floor(value / HOUR)
    const minutes = Math.floor((value % HOUR) / MINUTE)
    return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`
  }
  const days = Math.floor(value / DAY)
  const hours = Math.floor((value % DAY) / HOUR)
  return hours === 0 ? `${days} d` : `${days} d ${hours} h`
}

function since(iso: string | null, now: number): number | null {
  if (iso === null) return null
  const at = Date.parse(iso)
  return Number.isFinite(at) ? now - at : null
}

function forHowLong(iso: string | null, now: number): string {
  const ms = since(iso, now)
  return ms === null ? '' : ` for ${durationWords(ms)}`
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`
}

/** `- ` lines, at most `LIST_MAX`, then how many more. */
function list(lines: string[]): string[] {
  const shown = lines.slice(0, LIST_MAX).map((line) => `- ${line}`)
  if (lines.length > LIST_MAX) shown.push(`- and ${lines.length - LIST_MAX} more`)
  return shown
}

function taskName(task: TaskSummary | undefined, id: string): string {
  return task === undefined || task.title === '' ? id : `${id} "${clip(task.title, 60)}"`
}

/** The first line: the project, its state, since when, and why. */
function stateLine(view: ProjectView, now: number): string {
  const { runState, supervisor } = view
  const head = `${view.project.name}: ${RUN_STATE_WORDS[runState.state]}`
  switch (runState.state) {
    case 'working':
      return `${head}, ${count(runState.agents, 'agent', 'agents')}${forHowLong(runState.since, now)}.`
    case 'stopped': {
      const reason = supervisor.halted?.reason
      const why = reason === undefined || reason === '' ? '' : ` Reason given: "${clip(reason, 120)}".`
      return `${head}${forHowLong(supervisor.halted?.at ?? runState.since, now)}: all work was stopped, and nothing runs until someone restarts the run.${why}`
    }
    case 'paused':
      return `${head}${forHowLong(supervisor.paused?.at ?? runState.since, now)}: no new work starts until you resume.`
    case 'held': {
      const holds = supervisor.holds.map((hold) => HOLD_WORDS[hold.kind])
      return `${head}${forHowLong(runState.since, now)}: ${holds.length > 0 ? holds.join('; ') : IDLE_REASON_WORDS.held}.`
    }
    default: {
      const reason = runState.idleReason === null ? '' : `: ${IDLE_REASON_WORDS[runState.idleReason]}`
      return `${head}${forHowLong(runState.since, now)}${reason}.`
    }
  }
}

function openQuestions(view: ProjectView, lane: Question['lane']): Question[] {
  return view.questions.filter((question) => question.status === 'open' && question.lane === lane)
}

/** The open questions for the owner, newest first, each with its one-line summary (the question when it has none). */
export function questionsForYou(view: ProjectView): { id: string; kind: string; summary: string }[] {
  return openQuestions(view, 'you')
    .map((question) => ({ question, at: Date.parse(question.createdAt ?? '') }))
    .sort((a, b) => (Number.isFinite(b.at) ? b.at : 0) - (Number.isFinite(a.at) ? a.at : 0))
    .slice(0, FOR_YOU_MAX)
    .map(({ question }) => ({
      id: question.id,
      kind: question.kind,
      summary: clip(question.summary !== '' ? question.summary : question.question, QUESTION_MAX),
    }))
}

function questionLine(question: Question, now: number): string {
  const text = question.summary !== '' ? question.summary : question.question
  const age = since(question.createdAt, now)
  return `${question.id}${age === null ? '' : ` (${durationWords(age)} ago)`}: ${clip(text, QUESTION_MAX)}`
}

function activityLine(activity: Activity, tasks: Map<string, TaskSummary>, now: number): string {
  const what = ACTIVITY_WORDS[activity.kind]
  const elapsed = since(activity.startedAt, now)
  const time =
    elapsed === null
      ? ''
      : `, ${durationWords(elapsed)}${activity.limitSeconds === null ? '' : ` of ${durationWords(activity.limitSeconds * 1000)}`}`
  if (activity.taskId === null) return `${what}${time}`
  const task = taskName(tasks.get(activity.taskId), activity.taskId)
  return `${task}${activity.attempt === null ? '' : `, try ${activity.attempt}`}: ${what}${time}`
}

function suiteLine(view: ProjectView, now: number): string | null {
  const suite = view.health?.suite
  if (suite === undefined) return null
  const last = since(suite.lastRunAt, now)
  const lastRun = last === null ? '' : `, last run ${durationWords(last)} ago`
  if (suite.state === 'unknown') return `Full test suite: no result yet${lastRun}.`
  return `Full test suite: ${suite.state}${forHowLong(suite.since, now)}${lastRun}.`
}

/** What else the owner may want to know: notices, and alerts the lines above do not already say. */
function alsoLines(view: ProjectView): string[] {
  const notices = view.supervisor.notices.map((notice) => NOTICE_WORDS[notice.kind])
  const alerts = view.alerts
    .filter((alert) => alert.kind === 'work-taken-back' || alert.kind === 'budget-high' || alert.kind === 'unreadable')
    .map((alert) => ALERT_WORDS[alert.kind])
  return [...new Set([...notices, ...alerts])]
}

/**
 * The run now: its state and since when, what waits for the owner, the tries and steps in flight, the full
 * test suite's last result.
 */
export function statusText(view: ProjectView, now: number): string {
  const tasks = new Map(view.tasks.map((task) => [task.id, task]))
  const lines = [stateLine(view, now)]
  const forYou = openQuestions(view, 'you')
  if (forYou.length === 0) lines.push('Nothing waits for you.')
  else {
    lines.push(`Waits for you: ${count(forYou.length, 'question', 'questions')}.`)
    lines.push(...list(forYou.map((question) => questionLine(question, now))))
  }
  const technical = openQuestions(view, 'operator').length
  if (technical > 0) lines.push(`Technical issues for the run operator: ${technical}.`)
  if (view.activities.length === 0) lines.push('Nothing is in flight.')
  else {
    lines.push(`In flight: ${count(view.activities.length, 'step', 'steps')}.`)
    lines.push(...list(view.activities.map((activity) => activityLine(activity, tasks, now))))
  }
  const suite = suiteLine(view, now)
  if (suite !== null) lines.push(suite)
  const also = alsoLines(view)
  if (also.length > 0) lines.push(`Also: ${also.join('; ')}.`)
  return lines.join('\n')
}

const DONE: ReadonlySet<TaskStatus | 'unknown'> = new Set(['merged', 'accepted', 'satisfied'])
/** Withdrawn and not admitted: not part of the work, so not counted. */
const OUT: ReadonlySet<TaskStatus | 'unknown'> = new Set(['superseded', 'rejected'])

/** The numbers both texts rest on: tasks counted (withdrawn ones left out), done, being built, questions for the owner. */
export function statusCounts(view: ProjectView): {
  tasks: number
  done: number
  running: number
  questionsForYou: number
} {
  const counted = view.tasks.filter((task) => !OUT.has(task.status))
  return {
    tasks: counted.length,
    done: counted.filter((task) => DONE.has(task.status)).length,
    running: counted.filter((task) => task.status === 'running').length,
    questionsForYou: openQuestions(view, 'you').length,
  }
}

/** Progress toward the goal: what is done, being built, next, waiting, and what needs the owner. */
export function progressText(view: ProjectView, now: number): string {
  const tasks = new Map(view.tasks.map((task) => [task.id, task]))
  const counted = view.tasks.filter((task) => !OUT.has(task.status))
  const done = counted.filter((task) => DONE.has(task.status))
  const forYourLook = counted.filter((task) => task.status === 'accepted').length
  const lines = [
    `${view.project.name}: ${done.length} of ${count(counted.length, 'task', 'tasks')} done${forYourLook > 0 ? ` (${forYourLook} of them ${forYourLook === 1 ? 'waits' : 'wait'} for your look)` : ''}.`,
  ]
  const lastDone = done
    .map((task) => ({ task, at: since(task.accepted?.at ?? null, now) }))
    .filter((entry): entry is { task: TaskSummary; at: number } => entry.at !== null)
    .sort((a, b) => a.at - b.at)[0]
  if (lastDone !== undefined)
    lines.push(`Last finished: ${taskName(lastDone.task, lastDone.task.id)}, ${durationWords(lastDone.at)} ago.`)
  const building = counted.filter((task) => task.status === 'running')
  if (building.length > 0) {
    lines.push(`Being built: ${building.length}.`)
    lines.push(
      ...list(
        building.map((task) => `${taskName(task, task.id)}${task.running === null ? '' : `, try ${task.running.n}`}`),
      ),
    )
  }
  const next = view.runOrder.entries
    .filter((entry) => entry.position !== null)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
  if (next.length > 0) {
    lines.push('Next:')
    lines.push(...list(next.map((entry) => taskName(tasks.get(entry.taskId), entry.taskId))))
  }
  const waiting = new Map<string, number>()
  for (const entry of view.runOrder.entries) {
    if (entry.position !== null || entry.waitsFor === null) continue
    const words = WAIT_KIND_WORDS[entry.waitsFor.kind]
    waiting.set(words, (waiting.get(words) ?? 0) + 1)
  }
  // The words say "waits for …" of one task.
  const verb = (words: string, n: number) => (n === 1 ? words : words.replace(/^waits /, 'wait '))
  if (waiting.size > 0)
    lines.push(
      `Waiting: ${[...waiting].map(([words, n]) => `${count(n, 'task', 'tasks')} ${verb(words, n)}`).join('; ')}.`,
    )
  const stuck = counted.filter((task) => task.status === 'blocked' || task.status === 'failed').length
  if (stuck > 0) lines.push(`Blocked or failed: ${count(stuck, 'task', 'tasks')}.`)
  const forYou = openQuestions(view, 'you').length
  const needs = [
    ...(forYou > 0 ? [count(forYou, 'question', 'questions')] : []),
    ...(forYourLook > 0 ? [`${count(forYourLook, 'finished task', 'finished tasks')} to look at`] : []),
  ]
  lines.push(needs.length === 0 ? 'Nothing needs you.' : `Needs you: ${needs.join(', ')}.`)
  return lines.join('\n')
}
