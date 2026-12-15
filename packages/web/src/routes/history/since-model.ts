/**
 * "Since you last looked" in words (PRODUCT REV-9; lane F): one line per kind of thing that happened, with
 * a few examples. Pure, so the wording is tested on its own.
 */
import {
  KILL_REASON_WORDS,
  type KillReason,
  OPERATOR_ACTION_WORDS,
  OUTCOME_WORDS,
  type Outcome,
  QUESTION_KIND_WORDS,
  type QuestionKind,
  type RunSummary,
  STANDING_CAUSE_WORDS,
  STANDING_WORDS,
  tryWords,
} from '@ratchet-ui/shared'
import { formatDuration } from '../../lib/format/time.ts'

export interface SinceItem {
  key: string
  text: string
  /** The task it is about, for a link. */
  taskId: string | null
  /** When it happened (items of one kind often read alike: "Something … is broken" three times). */
  at: string
  /**
   * For a stretch (RS-4): when it ended, so the item reads as a range from `at`; null while it still stands
   * ("to now"). Absent for what happened at one moment.
   */
  until?: string | null
}

export interface SinceLine {
  kind: 'stops' | 'accepted' | 'failed' | 'asked' | 'answered' | 'operator' | 'rollbacks'
  words: string
  items: SinceItem[]
  /** How many more there are than the items listed. */
  more: number
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/**
 * Who did it, as the Steer page names authors: Ratchet's default actor `human` is an operator at the command
 * line, `ui:<user>` that user in this interface, `ratchet` Ratchet itself; an agent's own name stays as it is.
 */
export function actorWords(by: string | null): string {
  if (by === null) return 'an operator'
  if (by === 'human') return 'an operator (at the command line)'
  if (by === 'ratchet' || by === 'supervisor') return 'Ratchet itself'
  if (by.startsWith('ui:')) return `${by.slice(3)} (in this interface)`
  return by
}

/** How many examples a line lists. */
export const EXAMPLES = 4

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

function line(kind: SinceLine['kind'], total: number, words: string, items: SinceItem[]): SinceLine | null {
  if (total === 0) return null
  // The newest first: what happened last is what the reader most likely wants.
  const newest = items.slice(-EXAMPLES).reverse()
  return { kind, words, items: newest, more: Math.max(0, total - newest.length) }
}

const titled = (taskId: string, title: string | null) => (title === null ? taskId : title)

type Stop = RunSummary['stops'][number]

/**
 * RS-4: a halt or a stall as one stretch with its length (not a line a cycle: the live halt of 21 November was
 * 8,790 journal lines of skipped cycles), why it stood, and how it ended.
 */
export function stopWords(stop: Stop): string {
  const length = `${STANDING_WORDS[stop.kind]} for ${formatDuration(stop.ms)}${stop.to === null ? ' so far' : ''}`
  const skipped =
    stop.skippedCycles > 0
      ? ` (${stop.skippedCycles.toLocaleString('en-US')} ${stop.skippedCycles === 1 ? 'cycle' : 'cycles'} skipped)`
      : ''
  const ended =
    stop.to === null
      ? ''
      : stop.kind === 'halted'
        ? `. ${capital(actorWords(stop.endedBy))} let it go on`
        : '. Then work moved again'
  return `${length}: ${STANDING_CAUSE_WORDS[stop.cause]}${skipped}${ended}`
}

export function sinceLines(summary: RunSummary): SinceLine[] {
  const { counts } = summary
  return [
    line(
      'stops',
      summary.stops.length,
      `The run stood still ${summary.stops.length === 1 ? 'once' : `${summary.stops.length} times`}`,
      summary.stops.map((stop, i) => ({
        key: `s${i}`,
        // A stretch that began before the journal the server holds is dated from the window's start.
        at: stop.from ?? summary.from,
        until: stop.to,
        text: stopWords(stop),
        taskId: null,
      })),
    ),
    line(
      'accepted',
      counts.accepted,
      `${plural(counts.accepted, 'task', 'tasks')} finished`,
      summary.accepted.map((entry) => ({
        key: `a${entry.seq}`,
        at: entry.at,
        text: titled(entry.taskId, entry.title),
        taskId: entry.taskId,
      })),
    ),
    line(
      'failed',
      counts.failed,
      `${plural(counts.failed, 'try', 'tries')} did not work out`,
      summary.failed.map((entry) => ({
        key: `f${entry.seq}`,
        at: entry.at,
        text: `${titled(entry.taskId, entry.title)}, try ${entry.attempt}: ${tryWords({
          outcome: (entry.outcome in OUTCOME_WORDS ? entry.outcome : 'unknown') as Outcome,
          killReason:
            entry.killReason !== null && entry.killReason in KILL_REASON_WORDS
              ? (entry.killReason as KillReason)
              : null,
        })}`,
        taskId: entry.taskId,
      })),
    ),
    line(
      'asked',
      counts.asked,
      `${plural(counts.asked, 'question was', 'questions were')} raised`,
      summary.asked.map((entry) => ({
        key: `q${entry.seq}`,
        at: entry.at,
        // Its id, as the Needs-you cards show it: alike questions are told apart, and a settled one is found again.
        text: `${entry.questionId} · ${QUESTION_KIND_WORDS[entry.kind as QuestionKind] ?? QUESTION_KIND_WORDS.unknown}`,
        taskId: entry.taskId,
      })),
    ),
    line(
      'answered',
      counts.answered,
      `${plural(counts.answered, 'question was', 'questions were')} settled`,
      summary.answered.map((entry) => ({
        key: `r${entry.seq}`,
        at: entry.at,
        text: `${entry.questionId} · ${QUESTION_KIND_WORDS[entry.kind as QuestionKind] ?? QUESTION_KIND_WORDS.unknown} — ${
          entry.by === 'supervisor' ? 'settled by Ratchet itself' : `answered by ${actorWords(entry.by)}`
        }`,
        taskId: entry.taskId,
      })),
    ),
    line(
      'operator',
      counts.operatorActions,
      `${plural(counts.operatorActions, 'thing was', 'things were')} done by operators (people or their agents)`,
      summary.operatorActions.map((entry) => ({
        key: `o${entry.seq}`,
        at: entry.at,
        text: capital(`${actorWords(entry.by)} ${OPERATOR_ACTION_WORDS[entry.action] ?? entry.action}`),
        taskId: entry.taskId,
      })),
    ),
    line(
      'rollbacks',
      counts.rollbacks,
      `finished work was taken back out ${plural(counts.rollbacks, 'time', 'times')}`,
      summary.rollbacks.map((entry) => ({
        key: `b${entry.seq}`,
        at: entry.at,
        text: `${entry.reverted.join(', ')}${entry.culprit === null ? '' : ` (the full test suite failed because of ${entry.culprit})`}`,
        taskId: entry.culprit,
      })),
    ),
  ].filter((entry): entry is SinceLine => entry !== null)
}

/** Whether anything at all happened. */
export function eventful(summary: RunSummary): boolean {
  return (
    Object.values(summary.counts).some((count) => count > 0) ||
    summary.stops.length > 0 ||
    (summary.spend?.calls ?? 0) > 0
  )
}
