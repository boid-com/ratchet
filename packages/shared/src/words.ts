/**
 * The words for every code (RULINGS 10). Facts travel as codes; this module is the one place that turns
 * them into words, for the client and for server-side notifications.
 *
 * Tables are ported from Ratchet's own (`serve.mjs` ACTIVITY_WORDS and QUESTION_WORDS, `progress.mjs`
 * STOP_WORDS, NOTICE_WORDS, OUTCOME_WORDS and `plainReason`, `page.mjs` element labels) where those exist,
 * with two adaptations: a command a person would type ("run ratchet resume") becomes the action it names,
 * and "Claude (cloud)" becomes "a cloud model" (frontier runners are not always Claude).
 *
 * Primary wording never uses Ratchet's internal terms (PRODUCT §4; `INTERNAL_TERMS`): the test suite
 * checks every table. The technical term may appear as secondary text through `TECHNICAL_TERMS`.
 */

export * from './words-activity.ts'
export * from './words-attempts.ts'
export * from './words-questions.ts'
export * from './words-settings.ts'
export * from './words-standing.ts'

/**
 * Ratchet's internal terms (`progress.mjs` INTERNAL_TERMS) and the further terms PRODUCT §4 replaces.
 * Matched at the start of a word, as Ratchet's `internalTermsIn` does.
 */
export const INTERNAL_TERMS = [
  'gate',
  'ledger',
  'hold',
  'dispatch',
  'tick',
  'tier',
  'escalation',
  'integration',
  'attempt',
  'sentinel',
  'seal',
  'canary',
  'baseline',
  'verifier',
  'regression',
  'halt',
] as const

/** The internal terms a text uses, in `INTERNAL_TERMS` order. */
export function internalTermsIn(text: string): string[] {
  const lower = text.toLowerCase()
  return INTERNAL_TERMS.filter((term) => new RegExp(`\\b${term}`).test(lower))
}
