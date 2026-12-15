/** Resolve project-wide pauses, holds and budget waits. */
import type { Question, RecordRef, RemedyStep, Standing, Supervisor } from '@ratchet-ui/shared'
import type { JournalFacts } from './journal-facts.ts'
import { capable, event, NOT_SAID, openQuestion, type StandingInput, step } from './standing-common.ts'

/** The start of the next UTC day: when a spent budget is new again (`budget.mjs` budgetDay). */
function nextBudgetDay(now: Date): string {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1))
  return next.toISOString()
}

type Hold = Supervisor['holds'][number]

/** The checkouts `holds.mjs` names in the reason of `integration-checked-out` ("<branch> is checked out in a, b"). */
function checkoutsOf(reason: string | null): string[] {
  const listed = / is checked out in (.+)$/.exec(reason ?? '')?.[1] ?? ''
  return listed
    .split(', ')
    .map((path) => path.trim())
    .filter((path) => path.startsWith('/'))
}

/**
 * What ends each hold of `holds.mjs` and who must act: FLOW.md F17.5 ("why a person, for what is left") and the
 * hold's own question (`holdEscalation`). A hold ends by itself once its condition is gone; the person acts where
 * only a person can remove the condition.
 */
function holdEnding(
  hold: Hold,
  question: Question | null,
  has: (capability: string) => boolean,
): { who: 'person' | 'ratchet'; remedy: RemedyStep[] } {
  const person = (...remedy: RemedyStep[]) => ({ who: 'person' as const, remedy })
  const answer = step(
    'answer',
    question === null ? ['ratchet', 'escalations'] : ['ratchet', 'escalations', question.id],
    question === null ? [] : [question.id],
  )
  switch (hold.kind) {
    case 'verification':
      // The verify step drains the reviewer's queue every cycle.
      return { who: 'ratchet', remedy: [step('wait', null)] }
    // A hold whose own question Ratchet opens (holdEscalation: no-progress, infra, baseline) waits for a person,
    // though Ratchet checks again every cycle and goes on by itself once the cause is repaired.
    case 'infra':
      return person({ ...step('doctor', ['ratchet', 'doctor']), note: 'resumes-by-itself' })
    case 'baseline':
      return person({ ...step('fix-suite', null), note: 'resumes-by-itself' }, step('sync', ['ratchet', 'sync']))
    case 'integration-checked-out': {
      const paths = checkoutsOf(hold.reason)
      if (paths.length === 0) return person(step('remove-checkout', ['git', 'worktree', 'list']))
      return person(...paths.map((path) => step('remove-checkout', ['git', '-C', path, 'switch', '--detach'], [path])))
    }
    case 'review-queue':
      return person(step('review', ['ratchet', 'review', 'list']))
    case 'escalations':
    case 'audit':
      return person(answer)
    case 'no-progress':
      return person(step('look', ['ratchet', 'digest']), step('resume', ['ratchet', 'resume']))
    case 'goal-met':
      return person(
        step('review', ['ratchet', 'review', 'list']),
        ...(has('goal.set') ? [step('new-goal', ['ratchet', 'goal', 'set', '--file', '<file>', '--approve'])] : []),
      )
    default:
      return person(answer)
  }
}

/**
 * How the work no task made came onto the branch, when `ratchet trust` took it in unchecked (F15.2: a hand edit
 * of state.json's integration that trust then sealed, as on 20 November): the record that says so.
 */
function trustedOf(foreign: NonNullable<JournalFacts['foreignHeld']>, facts: JournalFacts): RecordRef[] {
  const named = new Set(foreign.commits.map((entry) => entry.commit))
  return facts.trusted
    .filter((move) => move.commits.some((commit) => named.has(commit)))
    .map((move) => event(move.seq, 'integration.accepted', move.at))
}

/** A hold: all new tries wait (FLOW.md F17.5, "All new tries are held"). */
function heldStanding(hold: Hold, input: StandingInput): Standing {
  const questionId = input.holdQuestions.get(hold.kind) ?? null
  const question =
    input.questions.find((entry) => entry.id === questionId) ??
    (hold.kind === 'audit' ? openQuestion(input.questions, ['audit']) : null)
  // S7 held: the suite is red because of work no task made, which the batched run could not take out. The cause
  // rules out the environment: what a person does is undo or fix that change (lane R).
  const foreign = hold.kind === 'baseline' ? input.facts.foreignHeld : null
  const ending = holdEnding(hold, question, capable(input))
  const who = ending.who
  const remedy =
    foreign === null
      ? ending.remedy
      : ending.remedy.map((entry) =>
          entry.action === 'fix-suite' ? { ...entry, action: 'fix-foreign' as const } : entry,
        )
  const commits: RecordRef[] = (foreign?.commits ?? []).map((entry) => ({
    kind: 'commit',
    id: entry.commit,
    label: [entry.subject, entry.author === null ? null : `by ${entry.author}`].filter(Boolean).join(' ') || null,
    at: null,
  }))
  return {
    kind: 'held',
    since: hold.since,
    cause: {
      code: foreign !== null ? 'foreign' : hold.kind === 'unknown' ? 'halt' : hold.kind,
      detail: hold.reason,
      records: [
        ...(foreign === null
          ? []
          : [event(foreign.seq, 'batch.result', foreign.at), ...commits, ...trustedOf(foreign, input.facts)]),
        ...(question === null
          ? []
          : [{ kind: 'question' as const, id: question.id, label: question.kind, at: question.createdAt }]),
      ],
    },
    remedy,
    actor: { who, at: who === 'ratchet' ? (input.supervisor.schedule?.nextRunAt ?? null) : null },
    said: NOT_SAID,
  }
}

/** The stops of the whole run the run state already knows (paused, stuck, not scheduled, held, budget). */
export function wholeRun(input: StandingInput): Standing[] {
  const { supervisor, runState, now } = input
  const out: Standing[] = []
  const next = supervisor.schedule?.nextRunAt ?? null
  if (supervisor.lock?.stale === true) {
    out.push({
      kind: 'stuck',
      since: supervisor.lock.heartbeatAt,
      cause: {
        code: 'dead-holder',
        detail: `process ${supervisor.lock.pid}`,
        records: [{ kind: 'file', id: 'lock', label: 'lock', at: supervisor.lock.heartbeatAt }],
      },
      // The next cycle takes over a lock whose holder is gone (FLOW.md F17.6).
      remedy: [step('wait', null)],
      actor: { who: 'ratchet', at: next },
      said: NOT_SAID,
    })
  }
  if (supervisor.paused !== null) {
    out.push({
      kind: 'paused',
      since: supervisor.paused.at,
      cause: {
        code: 'person',
        detail: supervisor.paused.by,
        records: [{ kind: 'file', id: 'PAUSE', label: 'pause', at: supervisor.paused.at }],
      },
      remedy: [step('resume', ['ratchet', 'resume'])],
      actor: { who: 'person', at: null },
      said: NOT_SAID,
    })
  }
  const reason = input.reasonNow
  if (reason?.reason === 'not-scheduled') {
    const unit = supervisor.schedule?.unit ?? null
    out.push({
      kind: 'not-scheduled',
      since: supervisor.lastCycle?.endedAt ?? supervisor.lastCycle?.startedAt ?? runState.since,
      cause: { code: 'no-cycles', detail: reason.detail, records: [] },
      remedy: [
        step(
          'start-schedule',
          unit === null ? ['ratchet', 'timer', 'install'] : ['systemctl', '--user', 'start', unit],
        ),
      ],
      actor: { who: 'person', at: null },
      said: NOT_SAID,
    })
  }
  for (const hold of supervisor.holds) out.push(heldStanding(hold, input))
  if (reason?.reason === 'budget-spent') {
    out.push({
      kind: 'budget-spent',
      since: null,
      cause: { code: 'budget', detail: reason.detail, records: [] },
      remedy: [step('wait', null)],
      actor: { who: 'ratchet', at: nextBudgetDay(now) },
      said: NOT_SAID,
    })
  }
  return out
}
