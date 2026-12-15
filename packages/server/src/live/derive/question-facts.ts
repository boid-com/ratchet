/**
 * The facts behind a question of the flow packages' kinds (RS-3), read from the question's own record: the
 * refused plans and why, the commits set aside and their branches, the claim's audit and gaps, the try whose
 * reviewer could not decide. Records are read as the vendored Ratchet writes them; one that does not read
 * gives null, and the card still explains its kind.
 */
import { type QuestionDetail, type QuestionFacts, QuestionFactsSchema } from '@ratchet-ui/shared'
import * as v from 'valibot'

/** A branch as people name it: Ratchet records the full ref (`refs/heads/ratchet/foreign/<stamp>`). */
const HEADS = 'refs/heads/'

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const str = (value: unknown): string => (typeof value === 'string' ? value : '')
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)

/** What the record says, in the shape of its kind, before it is checked. */
function factsOf(kind: string, context: Record<string, unknown>): unknown {
  switch (kind) {
    case 'plan-refused': {
      const plans = list(context.plans)
      return {
        kind,
        count: num(context.count) ?? plans.length,
        plans: plans.map((plan) => {
          const p = record(plan)
          return {
            n: num(p.n),
            roots: list(p.roots).map((root) => {
              const r = record(root)
              return { taskId: str(r.taskId), title: str(r.title), detail: str(r.detail) }
            }),
            dependents: num(p.dependents) ?? 0,
          }
        }),
      }
    }
    case 'foreign-set-aside':
      return {
        kind,
        setAside: list(context.setAside).map((entry) => {
          const e = record(entry)
          return {
            commit: str(e.commit),
            author: str(e.author),
            subject: str(e.subject),
            branch: str(e.ref).replace(HEADS, ''),
          }
        }),
      }
    case 'goal-claim':
      return {
        kind,
        plan: num(context.plan),
        audit: num(context.audit),
        gaps: list(context.gaps).filter((gap): gap is string => typeof gap === 'string'),
        handbacks: num(context.handbacks) ?? 0,
      }
    case 'ambiguity':
      return { kind, attempt: num(context.attempt) }
    default:
      return null
  }
}

/**
 * Work no task made named as where the full suite first fails (`batch.mjs` nothingReverted, reason `no-task` or
 * `foreign`, with `foreign`), on a question of any other kind (a baseline hold's is `infra`): RS38-L1.
 */
function foreignCauseOf(context: Record<string, unknown>): unknown {
  const foreign = list(context.foreign)
  if (!(context.reason === 'no-task' || context.reason === 'foreign') || foreign.length === 0) return null
  return {
    kind: 'suite-foreign',
    foreign: foreign.map((entry) => {
      const e = record(entry)
      return { commit: str(e.commit), author: str(e.author), subject: str(e.subject) }
    }),
  }
}

/**
 * The facts of a question of `EXPLAINED_QUESTION_KINDS`, or of one whose record names work no task made as the
 * suite's cause; null otherwise, or for a record that does not read.
 */
export function questionFacts(question: Pick<QuestionDetail, 'kind' | 'context'>): QuestionFacts | null {
  const context = record(question.context)
  const facts = factsOf(question.kind, context) ?? foreignCauseOf(context)
  if (facts === null) return null
  const parsed = v.safeParse(QuestionFactsSchema, facts)
  return parsed.success ? parsed.output : null
}
