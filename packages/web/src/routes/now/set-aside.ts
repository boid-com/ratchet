/**
 * FL-20: on a release that can say set-aside work is not wanted (`ratchet integration discard`), a
 * `foreign-set-aside` question is settled by what happens to the work, never by an answer: Ratchet refuses
 * `decide` while the work waits (E_USAGE_SET_ASIDE) and closes the question itself once each piece is settled.
 * Lane F names the discard step in a piece's remedy only where the release has the command, so that step is the
 * sign; a release without it keeps the question answerable, as before.
 */
import type { ForeignWork, Question } from '@ratchet-ui/shared'

/** The pieces of set-aside work this question asks about that still wait, when they settle it; else none. */
export function settledByWork(question: Pick<Question, 'id' | 'kind'>, waiting: readonly ForeignWork[]): ForeignWork[] {
  if (question.kind !== 'foreign-set-aside') return []
  const pieces = waiting.filter((work) => work.question === question.id)
  return pieces.some((work) => work.remedy.some((step) => step.action === 'integration-discard')) ? pieces : []
}
