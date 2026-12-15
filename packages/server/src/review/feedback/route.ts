/**
 * Where a feedback item should go, and the words that go there (REV-5, REV-6, ARCHITECTURE §15, ruling 21).
 *
 * The proposal follows what the comment is about: work that is still open gets task guidance (its next try
 * reads it); finished work, a requirement or a version gets planner guidance naming the version. A directive
 * is always a choice, and a formal discovery change request is never proposed, only offered with its
 * consequence stated (ruling 21).
 */
import { FEEDBACK_MESSAGE_MAX_CHARS, type FeedbackAnchor, type FeedbackRoute, type Preview } from '@ratchet-ui/shared'

/** Task states in which guidance still reaches a try (the task has not finished or been retired). */
const OPEN = new Set(['proposed', 'ready', 'running', 'gated', 'blocked', 'failed'])

export interface RouteFacts {
  /** A task's status, or null when there is no such task. */
  taskStatus(taskId: string): string | null
  /** A preview of the project, or null. */
  preview(previewId: string): Preview | null
}

export function proposeRoute(anchor: FeedbackAnchor, facts: RouteFacts): FeedbackRoute {
  const open = (taskId: string | null) => taskId !== null && OPEN.has(facts.taskStatus(taskId) ?? '')
  switch (anchor.kind) {
    case 'task':
      return open(anchor.taskId)
        ? { kind: 'task-guidance', taskId: anchor.taskId }
        : { kind: 'planner-guidance', commit: null }
    case 'preview': {
      const preview = facts.preview(anchor.previewId)
      const taskId = preview?.taskId ?? null
      if (open(taskId)) return { kind: 'task-guidance', taskId: taskId as string }
      return { kind: 'planner-guidance', commit: anchor.commit ?? preview?.commit ?? null }
    }
    case 'commit':
      return { kind: 'planner-guidance', commit: anchor.commit }
    case 'requirement':
      return { kind: 'planner-guidance', commit: null }
  }
}

/** A new item id: short, unmistakable in a brief or a prompt. */
export const feedbackId = (random: () => string): string => `fb-${random().replace(/-/g, '').slice(0, 10)}`

const percent = (n: number) => `${Math.round(n * 100)} %`
const clock = (seconds: number) => {
  const m = Math.floor(seconds / 60)
  const s = seconds - m * 60
  return `${m}:${s.toFixed(1).padStart(4, '0')}`
}

/** What the item is about, in words an agent can act on. */
export function anchorWords(anchor: FeedbackAnchor, preview: Preview | null): string {
  switch (anchor.kind) {
    case 'task':
      return `task ${anchor.taskId}`
    case 'requirement':
      return `requirement ${anchor.requirementId}`
    case 'commit':
      return `version ${anchor.commit.slice(0, 8)}`
    case 'preview': {
      const commit = anchor.commit ?? preview?.commit ?? null
      const parts = [
        `the preview “${preview?.label ?? anchor.previewId}”${commit ? ` of version ${commit.slice(0, 8)}` : ''}`,
      ]
      if (preview?.name) parts.push(`(file ${preview.name})`)
      if (anchor.time !== null) parts.push(`at ${clock(anchor.time)}`)
      if (anchor.region !== null) {
        const r = anchor.region
        parts.push(
          `in the area from ${percent(r.x)} to ${percent(r.x + r.width)} across and ${percent(r.y)} to ${percent(r.y + r.height)} down`,
        )
      }
      return parts.join(' ')
    }
  }
}

/**
 * The message routing sends: the person's words, then what they are about and the item's id (by which its
 * hops are found in briefs and plan prompts). Never longer than Ratchet's guidance takes.
 */
export function messageOf(id: string, text: string, about: string): string {
  const tail = `\n\n(Feedback ${id} from the review, about ${about}.)`
  const room = FEEDBACK_MESSAGE_MAX_CHARS - tail.length
  const body = text.length <= room ? text : `${text.slice(0, Math.max(0, room - 1))}…`
  const message = `${body}${tail}`
  return message.length <= FEEDBACK_MESSAGE_MAX_CHARS ? message : `${text.slice(0, 1800)}\n\n(Feedback ${id}.)`
}
