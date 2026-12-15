/** Words of the Steer page that are not code tables (those live in `shared/words.ts`, ruling 10). */
import { type DirectiveKind, LESSONS_IN_BRIEFS } from '@ratchet-ui/shared'

/**
 * Who made a change or wrote a note, in words: `ui:owner` → "owner, in this interface"; Ratchet's default
 * actor `human` → "an operator at the command line"; `ratchet` (notes the supervisor writes) → "Ratchet itself".
 */
export function authorWords(author: string | null): string {
  if (author === null) return 'someone (not recorded)'
  if (author.startsWith('ui:')) return `${author.slice(3)}, in this interface`
  if (author === 'human') return 'an operator at the command line'
  if (author === 'ratchet') return 'Ratchet itself'
  return author
}

const number = (value: number) => value.toLocaleString('en')

/** What a directive is for and who reads it. */
export const DIRECTIVE_PURPOSE: Readonly<Record<DirectiveKind, string>> = {
  decisions:
    'Workers, planners, coaches, managers and auditors read these rules in full. For an unbiased check, the independent reviewer does not.',
  lessons: `Advice for workers from earlier work. Worker briefs and the planner include its first ${number(LESSONS_IN_BRIEFS)} characters.`,
}

/** What an editor says while its directive is empty (a new project), in place of the text. */
export const EMPTY_WORDS: Readonly<Record<DirectiveKind, string>> = {
  decisions: 'No standing decisions yet. Example: keep the public API compatible.',
  lessons: 'No lessons yet. Record a lesson from a previous task.',
}

/** The size meter's words. */
export function sizeWords(kind: DirectiveKind, chars: number, limit: number): string {
  if (kind === 'decisions') {
    const over = chars > limit ? ` · ${number(chars - limit)} over the limit` : ''
    return `${number(chars)} of ${number(limit)} characters${over}`
  }
  if (chars <= LESSONS_IN_BRIEFS) return `${number(chars)} of ${number(LESSONS_IN_BRIEFS)} characters reach every brief`
  return `${number(chars)} characters · briefs include only the first ${number(LESSONS_IN_BRIEFS)}`
}

export { number as formatCount }
