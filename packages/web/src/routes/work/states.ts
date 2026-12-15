/**
 * How a task's state looks on the map, board and list (WRK-2): a tone, a short word and a glyph, so colour
 * is never the only signal. Longer explanations come from `TASK_STATUS_WORDS` in `words.ts`.
 */
import {
  BOARD_COLUMN_OF,
  type BoardColumn,
  TASK_STATUS_WORDS,
  type TaskNode,
  type TaskStatus,
} from '@ratchet-ui/shared'
import type { Tone } from '../../lib/ui/tone.ts'

export interface StateLook {
  tone: Tone
  /** One or two words for a pill. */
  label: string
  /** A glyph that differs per state, for readers who cannot tell the colours apart. */
  glyph: string
  /** The sentence for a tooltip or a screen reader. */
  words: string
  column: BoardColumn
}

const LOOKS: Readonly<Record<TaskStatus, { tone: Tone; label: string; glyph: string }>> = {
  proposed: { tone: 'wait', label: 'Proposed', glyph: '◇' },
  ready: { tone: 'wait', label: 'Ready', glyph: '○' },
  running: { tone: 'run', label: 'Running', glyph: '▶' },
  gated: { tone: 'wait', label: 'In review', glyph: '◐' },
  accepted: { tone: 'ok', label: 'For your look', glyph: '◉' },
  merged: { tone: 'ok', label: 'Done', glyph: '✓' },
  satisfied: { tone: 'ok', label: 'Done', glyph: '✓' },
  blocked: { tone: 'warn', label: 'Blocked', glyph: '‖' },
  failed: { tone: 'bad', label: 'Failed', glyph: '✕' },
  rejected: { tone: 'mute', label: 'Not admitted', glyph: '⊘' },
  superseded: { tone: 'mute', label: 'Withdrawn', glyph: '–' },
  unknown: { tone: 'mute', label: 'Unknown', glyph: '?' },
}

/** Finished or withdrawn: work the map draws quietly, so what is still open stands out (WRK-1). */
const SETTLED = new Set<string>(['merged', 'satisfied', 'rejected', 'superseded'])

/** Whether a task in this state still needs something: running, waiting, blocked, failed, or for the owner's look. */
export function isOpen(status: string): boolean {
  return !SETTLED.has(status)
}

export function isTaskStatus(status: string): status is TaskStatus {
  return Object.hasOwn(LOOKS, status)
}

export function stateLook(status: string): StateLook {
  const code: TaskStatus = isTaskStatus(status) ? status : 'unknown'
  return { ...LOOKS[code], words: TASK_STATUS_WORDS[code], column: BOARD_COLUMN_OF[code] }
}

/** The look of a try by its outcome: running, accepted, or anything else (failed in some way). */
export function tryLook(outcome: string | null, running: boolean): { tone: Tone; glyph: string } {
  if (running) return { tone: 'run', glyph: '▶' }
  if (outcome === 'accepted' || outcome === 'satisfied') return { tone: 'ok', glyph: '✓' }
  if (outcome === null) return { tone: 'mute', glyph: '?' }
  return { tone: 'bad', glyph: '✕' }
}

/** A try's outcome in two or three words, for a small map node (the full sentence is `OUTCOME_WORDS`). */
const OUTCOME_SHORT: Readonly<Record<string, string>> = {
  accepted: 'accepted',
  satisfied: 'already done',
  'contract-conflict': 'test conflict',
  'no-change': 'no change',
  'gate-fail': 'check failed',
  'tamper-reject': 'tests changed',
  'scope-violation': 'out of scope',
  'too-large': 'too large',
  'not-improved': 'not better',
  'verify-fail': 'review found a fault',
  'verify-held': 'awaiting review',
  'integration-conflict': 'clashed',
  'blocked-report': 'asked for help',
  infra: 'environment',
  aborted: 'stopped',
  crashed: 'crashed',
  trespass: 'out of bounds',
  'check-missing': 'tests missing',
}

export function outcomeShort(outcome: string | null, running: boolean): string {
  if (running) return 'running'
  if (outcome === null) return ''
  return OUTCOME_SHORT[outcome] ?? outcome
}

/** How a task's guided tries are marked where its tries are listed or counted (GDN-5). */
export interface GuidedMark {
  /** The mark: "guided", or "2 guided" when guidance reached several tries. */
  text: string
  /** The sentence for a tooltip or a screen reader. */
  words: string
}

/**
 * The guided mark of a task: null when guidance reached none of its tries. `running` is the try running now and
 * whether guidance has reached it already (the server knows it from the runner's receipt, before Ratchet records it).
 */
export function guidedMark(
  tries: number,
  guided: number,
  running: { n: number; steered?: boolean | undefined } | null,
): GuidedMark | null {
  if (guided <= 0) return null
  const text = guided === 1 ? 'guided' : `${guided} guided`
  if (running?.steered === true)
    return {
      text,
      words:
        guided === 1
          ? `The operator guided try ${running.n}, running now.`
          : `The operator guided ${guided} of its ${tries} tries, try ${running.n} (running now) among them.`,
    }
  if (guided >= tries)
    return {
      text,
      words: tries === 1 ? 'The operator guided its try.' : `The operator guided all ${tries} of its tries.`,
    }
  return { text, words: `The operator guided ${guided} of its ${tries} tries.` }
}

/** The guided mark of a task on the map. */
export function taskGuided(
  node: Pick<TaskNode, 'tries' | 'guidedTries' | 'runningTry' | 'runningGuided'>,
): GuidedMark | null {
  return guidedMark(
    node.tries,
    node.guidedTries,
    node.runningTry === null ? null : { n: node.runningTry, steered: node.runningGuided },
  )
}
