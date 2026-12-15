/** Diagnose a stalled run, rejected plans and outstanding goal claims. */

import type { RecordRef, Standing, Task } from '@ratchet-ui/shared'
import { IDLE_ALERT_MS } from './alerts.ts'
import { event, NOT_SAID, openQuestion, type StandingInput, step } from './standing-common.ts'

/**
 * S2: nothing has moved (no try started or ended, no work integrated) while tasks are ready, and no other stop
 * says why. Ratchet says so itself with `notify.stallMinutes` above 0 (`run.stalled`); else the interface applies
 * Ratchet's own rule (`tick.mjs` stalledSince) with the idle-with-work alert's ten minutes, while cycles come.
 */
export function stalled(input: StandingInput): Standing | null {
  const { facts, now } = input
  const said = facts.stalled
  const ready = input.tasks.filter((task) => task.status === 'ready')
  const moved = facts.lastMoved ?? facts.firstAt
  // Only when the run state finds no other reason: between cycles with work in line, or nothing that can start.
  const why = input.reasonNow?.reason ?? null
  const ownFacts =
    (why === 'between-cycles' || why === 'nothing-eligible') &&
    ready.length > 0 &&
    moved !== null &&
    now.getTime() - Date.parse(moved) >= IDLE_ALERT_MS
  if (said === null && !ownFacts) return null
  const since = said?.since ?? moved
  const causes = stallCauses(ready, input)
  const asked = causes
    .filter((record) => record.kind === 'question')
    .map((record) => step('answer', ['ratchet', 'decide', record.id, '<answer>'], [record.id]))
  const holds = said?.holds.length ? ` (holds: ${said.holds.join(', ')})` : ''
  return {
    kind: 'stalled',
    since,
    cause: {
      code: 'stall',
      detail: `${said?.ready ?? ready.length} ready${holds}${why === null ? '' : `; ${why}`}`,
      records: [...(said === null ? [] : [event(said.seq, 'run.stalled', said.at)]), ...causes],
    },
    // The question a blocked task waits on is the way out; with none in the records, a person finds why.
    remedy: asked.length > 0 ? asked : [step('find-stall', ['ratchet', 'status'])],
    actor: { who: 'person', at: null },
    said: said === null ? NOT_SAID : { times: said.times, lastAt: said.at, skippedCycles: 0 },
  }
}

/**
 * S2, the likeliest cause the records give: the ready tasks, and what they wait for when it cannot finish by
 * itself: a task they depend on that is blocked or failed, with its open question.
 */
function stallCauses(ready: readonly Task[], input: StandingInput): RecordRef[] {
  const byId = new Map(input.tasks.map((task) => [task.id, task]))
  const stuck = new Set(
    ready.flatMap((task) => task.deps.filter((id) => ['blocked', 'failed'].includes(byId.get(id)?.status ?? ''))),
  )
  return [
    ...ready.slice(0, 10).map((task): RecordRef => ({ kind: 'task', id: task.id, label: 'ready', at: null })),
    ...[...stuck].map((id): RecordRef => ({ kind: 'task', id, label: byId.get(id)?.statusReason || null, at: null })),
    ...input.questions
      .filter((question) => question.status === 'open' && question.taskId !== null && stuck.has(question.taskId))
      .map(
        (question): RecordRef => ({ kind: 'question', id: question.id, label: question.kind, at: question.createdAt }),
      ),
  ]
}

/**
 * S2 behind a hold: Ratchet reports a stall (`run.stalled { holds }`) while a hold stands, and the hold is the
 * likeliest cause the records give. The hold stays the standing; the reports are among its records and say how
 * often Ratchet said so.
 */
export function withStallReport(entry: Standing, input: StandingInput): Standing {
  const said = input.facts.stalled
  if (said === null || entry.kind !== 'held' || !said.holds.includes(entry.cause.code)) return entry
  return {
    ...entry,
    cause: { ...entry.cause, records: [...entry.cause.records, event(said.seq, 'run.stalled', said.at)] },
    said: { times: said.times, lastAt: said.at, skippedCycles: 0 },
  }
}

/**
 * S3: the plans Ratchet made were refused at admission `plan.maxRefusedPlans` times in a row, and it asked the
 * owner (`plan-refused`, FLOW.md F16.3). Planning waits; the tasks there are go on. Before the bound Ratchet plans
 * again by itself, with the refusals in the next prompt: nothing stands then.
 */
export function planningRefused(input: StandingInput): Standing | null {
  const question = openQuestion(input.questions, ['plan-refused'])
  const plans = input.facts.refusedPlans
  if (question === null) return null
  return {
    kind: 'planning-refused',
    since: plans[0]?.at ?? question.createdAt,
    cause: {
      code: 'plan-refused',
      detail: question.question,
      records: [
        ...plans.map(
          (plan): RecordRef => ({
            kind: 'plan',
            id: String(plan.n ?? plan.seq),
            label: plan.roots.join(', '),
            at: plan.at,
          }),
        ),
        { kind: 'question', id: question.id, label: question.kind, at: question.createdAt },
      ],
    },
    remedy: [
      step('answer', ['ratchet', 'decide', question.id, '<what the planner should be told>'], [question.id]),
      step('resume', ['ratchet', 'resume']),
    ],
    actor: { who: 'person', at: null },
    said: NOT_SAID,
  }
}

/**
 * S4: the planner proposed nothing, as if the goal were met (FL-12, `goalClaims.mode: "check"`). With gaps in the
 * requirement audit and hand-backs left, Ratchet hands them back and plans again by itself; else it asks the owner
 * (`goal-claim`), and automatic planning waits for the answer.
 */
export function goalClaimed(input: StandingInput): Standing | null {
  const claim = input.facts.goalClaim
  if (claim === null) return null
  const question = openQuestion(input.questions, ['goal-claim'])
  const gaps = claim.gaps.length === 0 ? 'no requirement left open' : `not working yet: ${claim.gaps.join(', ')}`
  const records: RecordRef[] = [
    event(claim.seq, 'plan.claim', claim.at),
    ...(claim.n === null ? [] : [{ kind: 'plan' as const, id: String(claim.n), label: null, at: claim.at }]),
    ...(claim.audit === null ? [] : [{ kind: 'audit' as const, id: String(claim.audit), label: null, at: null }]),
    ...(question === null
      ? []
      : [{ kind: 'question' as const, id: question.id, label: question.kind, at: question.createdAt }]),
  ]
  return {
    kind: 'goal-claimed',
    since: claim.firstAt,
    cause: { code: 'goal-claim', detail: `${gaps}; handed back ${claim.handback} times`, records },
    // Handed back, the next plan carries the gaps by itself; asked, automatic planning waits for the answer.
    remedy:
      question === null
        ? [step('wait', null)]
        : [
            step('answer', ['ratchet', 'decide', question.id, '<what is missing>'], [question.id]),
            step('pause', ['ratchet', 'pause']),
          ],
    actor:
      question === null
        ? { who: 'ratchet', at: input.supervisor.schedule?.nextRunAt ?? null }
        : { who: 'person', at: null },
    said: NOT_SAID,
  }
}
