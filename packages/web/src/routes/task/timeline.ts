/**
 * TSK-7: a task's questions, rulings, operator actions, guidance and turning points as one timeline,
 * from its task view and the journal events that name it. Pure.
 */
import {
  type JournalEvent,
  OPERATOR_ACTION_WORDS,
  OUTCOME_WORDS,
  type Outcome,
  QUESTION_KIND_WORDS,
  type QuestionKind,
  statusReasonWords,
  TASK_STATUS_WORDS,
  type TaskStatus,
  type TaskView,
} from '@ratchet-ui/shared'
import { capital } from '../../lib/transcript/format.ts'

export type TimelineKind = 'question' | 'ruling' | 'action' | 'guidance' | 'status' | 'try'

export interface TimelineItem {
  key: string
  at: string | null
  kind: TimelineKind
  text: string
  detail: string | null
  by: string | null
}

/** The journal event types the timeline uses. */
export const TIMELINE_EVENT_TYPES = [
  'human.action',
  'task.created',
  'task.status',
  'task.told',
  'guidance.delivered',
  'guidance.briefed',
  'guidance.cleared',
  'attempt.end',
] as const

/** Operator actions in words; another one in the shared words (Activity's), else by its name. */
const ACTION_WORDS: Record<string, string> = {
  'task.add': 'Added the task',
  'task.retry': 'Asked for another try',
  'task.reject': 'Rejected the task',
  'task.replace': 'Replaced the task',
  'task.approve': 'Approved the task',
  'task.drop-check': 'Dropped a check added by a review',
  'task.hold': 'Held the task',
  'task.edit': 'Edited the task',
  'task.priority': 'Changed the priority',
  'task.cancel': 'Stopped the try by hand',
  decide: 'Answered a question',
  'review.ack': 'Acknowledged the finished work',
}

const str = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)

/** Whether a journal event is about the task (its `taskId`, or one of its `taskIds`). */
export function concerns(event: JournalEvent, taskId: string): boolean {
  if (event.taskId === taskId) return true
  return Array.isArray(event.taskIds) && event.taskIds.includes(taskId)
}

export function taskTimeline(view: TaskView, journal: readonly JournalEvent[]): TimelineItem[] {
  const taskId = view.task.id
  const items: TimelineItem[] = []
  /** Journal order, for items of the same moment (questions come first). */
  const seqOf = new Map<TimelineItem, number>()
  // Ratchet journals the operator's `task.add` when the command has finished, after the creation and the
  // admission it caused: the task was added when it was created, and comes where its creation does.
  const creation = journal.find((event) => event.type === 'task.created' && event.taskId === taskId) ?? null
  for (const question of view.questions) {
    const kind = capital(QUESTION_KIND_WORDS[question.kind as QuestionKind] ?? 'question')
    items.push({
      key: `q:${question.id}`,
      at: question.createdAt,
      kind: 'question',
      text: `${kind}: ${question.summary || question.question}`,
      detail: question.recommendation,
      by: null,
    })
    if (question.status === 'resolved') {
      items.push({
        key: `r:${question.id}`,
        at: question.resolvedAt,
        kind: 'ruling',
        text: question.answer ? `Answered: ${question.answer}` : 'Resolved',
        detail: null,
        by: question.resolvedBy,
      })
    }
  }
  for (const event of journal) {
    if (!concerns(event, taskId)) continue
    const key = `j:${event.seq}`
    const before = items.length
    const by = str(event.by)
    switch (event.type) {
      case 'human.action': {
        const action = str(event.action) ?? 'action'
        // Guidance has events of its own (`task.told`, `guidance.cleared`), which say more: one line per message.
        if (action === 'task.tell' || action === 'task.tell.clear') break
        const extra = action === 'task.drop-check' ? str(event.checkId) : null
        const shared = OPERATOR_ACTION_WORDS[action]
        const text = ACTION_WORDS[action] ?? (shared === undefined ? action : capital(shared))
        const added = action === 'task.add' ? creation : null
        items.push({ key, at: added?.ts ?? event.ts, kind: 'action', text, detail: extra, by })
        if (added !== null) seqOf.set(items.at(-1) as TimelineItem, added.seq)
        break
      }
      case 'task.status': {
        const to = str(event.to)
        items.push({
          key,
          at: event.ts,
          kind: 'status',
          text: `Now ${to === null ? 'changed' : (TASK_STATUS_WORDS[to as TaskStatus] ?? to)}`,
          detail: statusReasonWords(str(event.reason)),
          by: null,
        })
        break
      }
      case 'task.told':
        items.push({
          key,
          at: event.ts,
          kind: 'guidance',
          text: event.live === true ? 'Guidance sent to the running worker' : 'Guidance sent for the next try',
          detail: typeof event.chars === 'number' ? `${event.chars} characters` : null,
          by,
        })
        break
      case 'guidance.delivered':
        items.push({
          key,
          at: event.ts,
          kind: 'guidance',
          text: `Guidance reached the worker of try ${event.attempt ?? '?'}`,
          detail: null,
          by: null,
        })
        break
      case 'guidance.briefed':
        items.push({
          key,
          at: event.ts,
          kind: 'guidance',
          text: `Guidance placed in the brief of try ${event.attempt ?? '?'}`,
          detail: null,
          by: null,
        })
        break
      case 'guidance.cleared':
        items.push({ key, at: event.ts, kind: 'guidance', text: 'Guidance withdrawn', detail: null, by })
        break
      case 'attempt.end': {
        const outcome = str(event.outcome)
        items.push({
          key,
          at: event.ts,
          kind: 'try',
          text: `Try ${event.attempt ?? '?'} ended: ${outcome === null ? 'no outcome' : (OUTCOME_WORDS[outcome as Outcome] ?? outcome)}`,
          detail: null,
          by: null,
        })
        break
      }
    }
    for (const item of items.slice(before)) if (!seqOf.has(item)) seqOf.set(item, event.seq)
  }
  return items.sort((a, b) => (a.at ?? '').localeCompare(b.at ?? '') || (seqOf.get(a) ?? -1) - (seqOf.get(b) ?? -1))
}
