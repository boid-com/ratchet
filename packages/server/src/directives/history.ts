/**
 * How a change of the standing decisions or the lessons is attributed (DIR-2; WP G1, "versions with their
 * actor where known"). Pure: journal events in, attributed changes out.
 *
 * Ratchet journals every sealed change of these files with its actor (CORE-1 `by`): `decisions.changed`,
 * `lessons.changed`, a `decide` (an answer appends its ruling to the decisions) and `trust` (an operator
 * vouched for a hand edit). The journal holds sizes, not texts: the text of a version is what this server
 * read from the file after the event.
 */
import type { DirectiveKind, JournalEvent, UnseenChange, VersionSource } from '@ratchet-ui/shared'

/** A journal event that changed one directive. */
export interface DirectiveChange {
  kind: DirectiveKind
  seq: number
  at: string
  author: string | null
  source: VersionSource
  questionId: string | null
  chars: number | null
}

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)
const count = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)

/** The directive changes one journal event records (none for most events). */
export function changesOf(event: JournalEvent): DirectiveChange[] {
  const base = { seq: event.seq, at: event.ts, author: text(event.by), questionId: null, chars: count(event.chars) }
  switch (event.type) {
    case 'decisions.changed':
      return [{ ...base, kind: 'decisions', source: 'set' }]
    case 'lessons.changed':
      return [{ ...base, kind: 'lessons', source: event.change === 'add' ? 'add' : 'set' }]
    case 'human.action':
      if (event.action === 'decide')
        return [{ ...base, kind: 'decisions', source: 'answer', questionId: text(event.id), chars: null }]
      if (event.action === 'trust') {
        // `accepted`: the paths whose hand edits the operator vouched for (absent in older releases).
        const files = Array.isArray(event.accepted) ? event.accepted.map(String) : null
        const touched = (name: string) => files === null || files.some((file) => file.endsWith(name))
        return [
          ...(touched('DECISIONS.md')
            ? [{ ...base, kind: 'decisions' as const, source: 'trust' as const, chars: null }]
            : []),
          ...(touched('LESSONS.md')
            ? [{ ...base, kind: 'lessons' as const, source: 'trust' as const, chars: null }]
            : []),
        ]
      }
      return []
    default:
      return []
  }
}

/** Whether any event of a batch may have changed a directive or a note (the cue to look at the files). */
export function concernsSteer(events: readonly JournalEvent[]): boolean {
  return events.some((event) => event.type === 'note.added' || changesOf(event).length > 0)
}

/**
 * The changes of one directive in the journal, oldest first. `events` may hold any events; only those
 * that changed `kind` are kept.
 */
export function directiveChanges(kind: DirectiveKind, events: readonly JournalEvent[]): DirectiveChange[] {
  return events.flatMap(changesOf).filter((change) => change.kind === kind)
}

/**
 * Changes the journal records but this server never saw the text of: those at or before the newest stored
 * version that no stored version is attributed to (before history started, or while the server was down).
 * Newest first.
 */
export function unseenChanges(
  changes: readonly DirectiveChange[],
  versions: readonly { journalSeq: number | null }[],
): UnseenChange[] {
  const attributed = new Set(versions.map((version) => version.journalSeq).filter((seq) => seq !== null))
  const horizon = Math.max(-1, ...versions.map((version) => version.journalSeq ?? -1))
  return changes
    .filter((change) => change.seq <= horizon && !attributed.has(change.seq))
    .map(({ at, author, source, questionId, chars, seq }) => ({
      at,
      author,
      source,
      questionId,
      chars,
      journalSeq: seq,
    }))
    .reverse()
}
