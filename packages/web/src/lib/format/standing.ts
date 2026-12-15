/**
 * RS-2: the standing (docs/briefs/RUN-STATES-BRIEF.md) in the words and tones of the site: the state word of
 * the top bar, the project list and the page title; whether the run waits for a person; where each record
 * behind a cause opens. Pure; the words come from `@ratchet-ui/shared`. A remedy's command to copy:
 * `shellLine` in `lib/standing/command.ts`.
 */
import {
  type ForeignWork,
  PLANNING_ONLY_STANDINGS,
  type RecordRef,
  type RunState,
  STANDING_WORDS,
  type Standing,
  type StandingKind,
  type TaskSummary,
} from '@ratchet-ui/shared'
import { pathOf } from '../../router.ts'
import type { Tone } from '../ui/tone.ts'

const TONES: Record<StandingKind, Tone> = {
  halted: 'bad',
  stalled: 'bad',
  stuck: 'bad',
  'not-scheduled': 'bad',
  paused: 'warn',
  held: 'warn',
  'planning-refused': 'warn',
  'goal-claimed': 'warn',
  'budget-spent': 'mute',
}

export function standingTone(kind: StandingKind): Tone {
  return TONES[kind]
}

/** Whether a standing stops planning only, while the tasks there are go on. */
export function planningOnly(standing: Standing): boolean {
  return PLANNING_ONLY_STANDINGS.includes(standing.kind)
}

/**
 * What stops the run, the one to read first: the first standing that keeps all new work from moving; null
 * while the run moves (a standing of planning only does not stop it) or for a view recorded before RS-1.
 */
export function stoppedBy(run: RunState): Standing | null {
  if (run.moving !== false) return null
  return run.standing?.find((standing) => !planningOnly(standing)) ?? null
}

/** The run's state in a word or two from what stops it, or null to keep the run state's own word. */
export function standingWord(run: RunState): { label: string; tone: Tone } | null {
  const first = stoppedBy(run)
  return first === null ? null : { label: STANDING_WORDS[first.kind], tone: TONES[first.kind] }
}

/** The owner's fourth question: whether anything in the run's way waits for a person to act. */
export function waitsForPerson(run: RunState | null | undefined): boolean {
  return run?.standing?.some((standing) => standing.actor.who === 'person') ?? false
}

/**
 * Where a record behind a cause opens: an event at its place in Activity, a question on Now, a task, a
 * commit in Review. Files, refs, requests, plans and audits have no page of their own: null (shown as text).
 */
export function recordHref(projectId: string, record: RecordRef): string | null {
  switch (record.kind) {
    case 'event':
      return /^\d+$/.test(record.id) ? `${pathOf('p', projectId, 'activity')}?seq=${record.id}` : null
    case 'question':
      // The card's id is the raw anchor; the address encodes it (a discovery id has a colon), and the page
      // decodes the address before it looks the card up.
      return `${pathOf('p', projectId, 'now')}#${encodeURIComponent(questionAnchor(record.id))}`
    case 'task':
      return pathOf('p', projectId, 'tasks', record.id)
    case 'commit':
      return pathOf('p', projectId, 'review', record.id)
    default:
      return null
  }
}

/** The element id of a question's card on Now, so that an address can name one question. */
export function questionAnchor(id: string): string {
  return `question-${id}`
}

/**
 * Ruling 40: what waits for the owner even while the run moves, counted under "Needs you": the tasks held for a
 * person to deal with (S5, S6), and the work no task made that still waits for a decision (S7). What Ratchet sorts
 * out by itself is not counted, and an item stops counting when Ratchet's records say it no longer waits.
 */
export interface WaitingForYouItems {
  held: readonly TaskSummary[]
  setAside: readonly ForeignWork[]
}

export function waitingForYou(tasks: readonly TaskSummary[], foreign: readonly ForeignWork[]): WaitingForYouItems {
  // The same rule as the project list's count (lane F's waitingForYouOf), so the row and the page agree.
  return {
    held: tasks.filter((task) => task.held?.actor?.who === 'person'),
    setAside: foreign.filter((work) => work.waits === true),
  }
}
