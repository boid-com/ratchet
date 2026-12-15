/**
 * Readers of Ratchet's Markdown records: notes for operators, the standing decisions, the lessons for
 * workers and the checkpoint. Pure; text in, entity out; redacted.
 */
import type { Note } from '@ratchet-ui/shared'
import { redactText } from '../../redact.ts'
import type { ConfigFacts } from './config.ts'
import { type Bytes, textOf } from './records.ts'

/** A note's heading in `NOTES.md` (`notes.mjs` ENTRY). */
const NOTE_HEADING = /^## (\S+) from (.+)$/

/** The notes of `NOTES.md`, newest first (DIR-4), parsed as Ratchet's `readNotes` does. */
export function readNotes(bytes: Bytes | null): Note[] {
  if (bytes === null) return []
  const notes: { at: string; from: string; lines: string[] }[] = []
  for (const line of textOf(bytes).split('\n')) {
    const head = NOTE_HEADING.exec(line)
    if (head !== null) notes.push({ at: head[1] ?? '', from: (head[2] ?? '').trim(), lines: [] })
    else notes.at(-1)?.lines.push(line)
  }
  return notes
    .map(({ at, from, lines }) => ({
      at: Number.isNaN(Date.parse(at)) ? null : at,
      from,
      text: redactText(lines.join('\n').trim()),
    }))
    .reverse()
}

/** How many characters of `LESSONS.md` reach a brief (`brief.mjs` LESSONS_MAX_CHARS). */
export const LESSONS_IN_BRIEFS = 2000
/** The longest `LESSONS.md` Ratchet accepts (`lessons.mjs` MAX_LESSONS_CHARS). */
export const LESSONS_MAX_CHARS = 20_000

/** `DECISIONS.md` or `LESSONS.md`, with its size against what Ratchet allows and what reaches a brief. */
export function readDirective(which: 'decisions' | 'lessons', bytes: Bytes | null, facts: ConfigFacts) {
  const text = bytes === null ? '' : redactText(textOf(bytes))
  const chars = [...text].length
  if (which === 'decisions') {
    // The whole file goes into every brief, up to the configured limit (brief.decisionsMaxChars).
    return {
      text,
      chars,
      limit: facts.brief.decisionsMaxChars,
      inBriefs: Math.min(chars, facts.brief.decisionsMaxChars),
    }
  }
  return { text, chars, limit: LESSONS_MAX_CHARS, inBriefs: Math.min(chars, LESSONS_IN_BRIEFS) }
}

/** `CHECKPOINT.md`: Ratchet's own present-tense summary, shown as written. */
export function readCheckpoint(bytes: Bytes | null): string | null {
  return bytes === null ? null : redactText(textOf(bytes))
}
