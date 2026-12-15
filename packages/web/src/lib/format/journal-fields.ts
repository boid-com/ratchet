import type { JournalEvent } from '@ratchet-ui/shared'
/** Reading a journal event's fields, and the few words every journal line shares (ACT-1). Pure. */

/** A non-empty string field, else null. */
export const str = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)

/** A finite number field, else null. */
export const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null

/** The non-empty strings of an array field; anything else is an empty list. */
export const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item !== '') : []

/** "1 try", "3 tries". */
export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** Who an agent role is, in words (journal `role` fields: `worker`, `verifier`, `planner`, …). */
export function roleWords(role: string | null): string {
  switch (role) {
    case 'worker':
      return 'a worker'
    case 'verifier':
      return 'the reviewer'
    case 'planner':
      return 'the planner'
    case 'manager':
      return 'the manager'
    case 'coach':
      return 'the coach'
    case 'auditor':
      return 'the project review'
    default:
      return 'an agent'
  }
}

/** Groups for the feed's kind filter. */
export type EventGroup = 'tries' | 'questions' | 'operator' | 'supervisor' | 'planning' | 'other'

export const EVENT_GROUP_WORDS: Readonly<Record<EventGroup, string>> = {
  tries: 'Tries',
  questions: 'Questions',
  operator: 'Operator actions',
  supervisor: 'Supervisor',
  planning: 'Planning and reviews',
  other: 'Other',
}

export type EventTone = 'ok' | 'bad' | 'warn' | 'run' | 'mute'

export interface EventLine {
  seq: number
  ts: string
  type: string
  group: EventGroup
  text: string
  tone: EventTone
  taskId: string | null
  /** Who did it, for operator actions: Ratchet's `by`/`from`, else null when Ratchet did not record it. */
  actor: string | null
  /** Technical detail shown as secondary text (a setting's key); may use Ratchet's own terms. */
  detail: string | null
}
export function inList<T extends string>(table: Readonly<Record<T, string>>, value: unknown): T | null {
  return typeof value === 'string' && Object.hasOwn(table, value) ? (value as T) : null
}
export interface EventWords {
  group: EventGroup
  text: string
  tone: EventTone
  /** Who did it, for lines that read after their actor (group `operator`). */
  actor?: string | null
  /** Ratchet's own spelling, shown as secondary text (a queued command and why it waits). */
  detail?: string | null
}

export type EventFormatter = (context: {
  event: JournalEvent
  task: string | null
  tryOf: string
  by: string | null
  id: string | null
  n: number | null
}) => EventWords

/** A title and semantic status, without the event envelope or private configuration values. */
export function line(
  group: EventGroup,
  text: string,
  tone: EventTone = 'mute',
  actor: string | null = null,
): EventWords {
  return { group, text, tone, actor }
}
