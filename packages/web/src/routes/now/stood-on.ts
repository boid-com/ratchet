/**
 * Ruling 39: the questions the project's current standing names as what the run waits on, each with the
 * standing that names it (the first, in the standing's order). A standing names a question by an `answer`
 * step of its remedy (the question is its target) or by a `question` among the records behind its cause.
 * Those questions are shown open and first on Needs you, whatever their lane; when no standing names one
 * any more, it goes back to its lane.
 */
import type { Question, Standing } from '@ratchet-ui/shared'

export function namedQuestions(standing: readonly Standing[]): Map<string, Standing> {
  const named = new Map<string, Standing>()
  for (const item of standing) {
    const answered = item.remedy.filter((step) => step.action === 'answer').flatMap((step) => step.targets)
    const recorded = item.cause.records.filter((record) => record.kind === 'question').map((record) => record.id)
    for (const id of [...answered, ...recorded]) if (!named.has(id)) named.set(id, item)
  }
  return named
}

/** The open questions the run stands on, in the standing's order, each with its standing. */
export function stoodOn(
  questions: readonly Question[],
  standing: readonly Standing[],
): { question: Question; standing: Standing }[] {
  const named = namedQuestions(standing)
  if (!named.size) return []
  const open = new Map<string, Question>()
  for (const question of questions) if (question.status === 'open') open.set(question.id, question)
  // A Map already preserves the order of the blocking steps. Avoid an index
  // search inside a sort comparator each time the live question list changes.
  const matches: { question: Question; standing: Standing }[] = []
  for (const [id, standing] of named) {
    const question = open.get(id)
    if (question) matches.push({ question, standing })
  }
  return matches
}
