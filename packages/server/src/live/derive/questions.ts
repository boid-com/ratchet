/**
 * Questions for a person (PRODUCT NOW-2, RULINGS 14): Ratchet's escalations are technical issues; Ratchet's
 * own user decisions (discovery questions, a plan revision, a preview to review) are the *for you* lane.
 * Summaries are templates filled from the records (ARCHITECTURE §5.4), never written by a model.
 */
import {
  type DiscoveryRecord,
  EXPLAINED_QUESTION_KINDS,
  type Question,
  type QuestionDetail,
  type QuestionFacts,
  questionFactsSentence,
  questionHeading,
  type Task,
} from '@ratchet-ui/shared'
import type { DiscoveryView } from '../../ratchet/read/discovery.ts'
import type { JournalFacts } from './journal-facts.ts'
import { questionFacts } from './question-facts.ts'

/** The first sentence of a text, at most `max` characters. */
export function firstSentence(text: string | null, max = 200): string | null {
  if (text === null) return null
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat === '') return null
  const end = flat.search(/[.!?](\s|$)/)
  const sentence = end < 0 ? flat : flat.slice(0, end + 1)
  return sentence.length > max ? `${sentence.slice(0, max - 1)}…` : sentence
}

/** Ratchet counts an open escalation as current work when its task is gone, blocked, failed or gated. */
function isActive(question: QuestionDetail, tasks: ReadonlyMap<string, Task>): boolean {
  if (question.status !== 'open') return false
  if (question.taskId === null) return true
  const status = tasks.get(question.taskId)?.status
  return status === undefined || status === 'blocked' || status === 'failed' || status === 'gated'
}

/**
 * A summary of at most two sentences: what it is about (and which task), then the recommendation's start. For
 * the flow packages' kinds, whose suggestions start with a command, the second sentence says what happened,
 * from the facts (or, for a reviewer's doubt, is the doubt itself) (RS-3).
 */
export function summarize(
  question: Pick<Question, 'kind' | 'recommendation' | 'question'>,
  task: Task | null,
  facts: QuestionFacts | null = null,
): string {
  const about = questionHeading({ kind: question.kind, facts })
  const first = task === null ? `${about}.` : `${about}: ${task.title.replace(/[.\s]+$/, '')}.`
  const explained = (EXPLAINED_QUESTION_KINDS as readonly string[]).includes(question.kind)
  const next = explained
    ? ((facts === null ? null : questionFactsSentence(facts)) ?? firstSentence(question.question))
    : (firstSentence(question.recommendation) ?? firstSentence(question.question))
  return next === null ? first : `${first} ${next}`
}

/**
 * An escalation as the `project` topic carries it: the context stays on the task topic and REST, but for the
 * flow packages' kinds the facts read from it come along (RS-3).
 */
export function questionOf(record: QuestionDetail, tasks: ReadonlyMap<string, Task>, facts: JournalFacts): Question {
  const { context: _context, ...question } = record
  const task = question.taskId === null ? null : (tasks.get(question.taskId) ?? null)
  const resolved = question.status === 'resolved' ? facts.resolvedBy.get(question.id) : undefined
  const known = questionFacts(record)
  return {
    ...question,
    lane: 'operator',
    summary: summarize(question, task, known),
    active: isActive(record, tasks),
    resolvedBy: resolved?.actor ?? null,
    facts: known,
  }
}

/**
 * Ratchet's user decisions (`progress.mjs` clientDecisions), as questions for you: each required question
 * not answered, the plan while it waits for the client's approval, and each element whose preview waits for
 * the client's review. `view` is Ratchet's discovery view (`ratchet/read/discovery.ts`); without it (a
 * record Ratchet would refuse) the plan is judged by its revisions alone and no element is known.
 */
export function decisionsOf(discovery: DiscoveryRecord | null, view: DiscoveryView | null = null): Question[] {
  if (discovery === null) return []
  const base = {
    taskId: null,
    status: 'open' as const,
    answer: null,
    createdAt: null,
    resolvedAt: null,
    lane: 'you' as const,
    active: true,
    resolvedBy: null,
  }
  const out: Question[] = []
  for (const question of discovery.questions) {
    // Ratchet counts an empty answer as none (`q.required && !q.answer`).
    if (!question.required || (question.answer ?? '') !== '') continue
    const text = question.prompt ?? ''
    out.push({
      ...base,
      id: `discovery:${question.id}`,
      kind: 'client-question',
      question: text,
      recommendation: null,
      summary: summarize({ kind: 'client-question', recommendation: null, question: text }, null),
    })
  }
  const draft = discovery.draft?.revision ?? null
  const planWaits =
    view === null
      ? draft !== null && draft !== (discovery.approved?.revision ?? null)
      : view.phase !== 'building' && !!view.revision
  const revision = view === null ? draft : view.revision
  if (planWaits) {
    const text = 'Review the product requirements and isolated elements before approving this plan.'
    out.push({
      ...base,
      id: 'discovery:plan',
      kind: 'plan-review',
      question: text,
      recommendation: null,
      summary: summarize({ kind: 'plan-review', recommendation: null, question: text }, null),
      clientDecision: revision === null ? null : { kind: 'plan', revision },
    })
  }
  for (const element of view?.elements ?? []) {
    if (element.state !== 'client-review') continue
    const text = `Review ${element.title} against its checklist and accept the preview or request changes.`
    out.push({
      ...base,
      id: `discovery:${element.id}`,
      kind: 'element-review',
      question: text,
      recommendation: null,
      summary: summarize({ kind: 'element-review', recommendation: null, question: text }, null),
      clientDecision:
        element.presentation === null
          ? null
          : {
              kind: 'element',
              element: element.id,
              presentation: element.presentation,
              commit: element.commit,
              criteria: element.criteria,
              reviewCriteria: element.reviewCriteria,
              reviewSteps: element.reviewSteps,
            },
    })
  }
  return out
}
