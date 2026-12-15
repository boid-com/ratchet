/**
 * The life of a guidance message in words (GDN-3): queued → waiting for the worker's next step or for the
 * next brief → read by the worker at a step of try N, or in the brief of try N → that try's outcome; or
 * withdrawn, or not sent. A message meant for a running worker that ended without reading it carries over into
 * the next brief, and says so.
 */
import { type AttemptSummary, type Command, type Guidance, OUTCOME_WORDS, recordRunId } from '@ratchet-ui/shared'
import type { Tone } from '../../../lib/ui/tone.ts'

export interface Life {
  tone: Tone
  /** One sentence; a time, when there is one, is shown beside it. */
  text: string
  at: string | null
}

/** What a message's command is doing while it runs, by target. */
const RUNNING: Readonly<Record<Guidance['target']['kind'], string>> = {
  task: 'Being stored in the task',
  planner: 'The planner is running with it',
  manager: 'The manager is reviewing with it',
}

/** The run a message to the planner or the manager ran with (`plan.N`, `manager.N`), or null. */
export function roleRunId(guidance: Guidance): string | null {
  if (guidance.state !== 'sent' || guidance.roleRun === null) return null
  if (guidance.target.kind === 'planner') return recordRunId('plan', guidance.roleRun)
  if (guidance.target.kind === 'manager') return recordRunId('manager', guidance.roleRun)
  return null
}

export function lifeOf(
  guidance: Guidance,
  command: Command | undefined,
  attempts: readonly AttemptSummary[] = [],
): Life {
  switch (guidance.state) {
    case 'queued':
      return {
        tone: 'wait',
        text:
          command?.state === 'waiting-lock'
            ? 'Queued: waiting for the supervisor to finish its current step'
            : command?.state === 'running'
              ? RUNNING[guidance.target.kind]
              : 'Queued',
        at: null,
      }
    case 'pending': {
      if (guidance.live !== true) return { tone: 'wait', text: 'Waiting for the next try’s brief', at: null }
      // Sent to a running worker whose try has ended without reading it: Ratchet puts it in the next brief.
      const sentTo = attempts.find((attempt) => attempt.n === guidance.attempt)
      if (sentTo !== undefined && !sentTo.running)
        return {
          tone: 'wait',
          text: `Not read by the worker of try ${sentTo.n}; it goes into the next try’s brief`,
          at: null,
        }
      return {
        tone: 'run',
        text: `Waiting for the worker's next step${guidance.attempt === null ? '' : ` (try ${guidance.attempt})`}`,
        at: null,
      }
    }
    case 'delivered':
      return {
        tone: 'ok',
        text: `Read by the worker at a step${guidance.attempt === null ? '' : ` of try ${guidance.attempt}`}`,
        at: guidance.deliveredAt,
      }
    case 'briefed': {
      const where = guidance.attempt === null ? 'the brief of the next try' : `the brief of try ${guidance.attempt}`
      return {
        tone: 'ok',
        // Sent to a running worker that ended without reading it: Ratchet carried it over.
        text: guidance.live === true ? `Not read by the running worker; carried over into ${where}` : `In ${where}`,
        at: null,
      }
    }
    case 'cleared':
      return { tone: 'mute', text: guidance.note ?? 'Withdrawn before an agent read it', at: null }
    case 'refused':
      return {
        tone: 'bad',
        text: `Not sent: ${guidance.note ?? (guidance.lint.refused.join(' ') || 'refused')}`,
        at: null,
      }
    case 'sent': {
      // To the planner or the manager (GDN-4): it ran now with the message, as that role's next run.
      const run = guidance.roleRun
      const text =
        guidance.target.kind === 'planner'
          ? `The planner ran with it${run === null ? '' : `: plan ${run}`}`
          : guidance.target.kind === 'manager'
            ? `The manager reviewed with it${run === null ? '' : `: review ${run}`}`
            : 'Sent'
      return { tone: 'ok', text, at: null }
    }
  }
}

/** How the try a message reached went, in words: under way, or its outcome; null before that try exists. */
export function tryAfter(attempts: readonly AttemptSummary[], n: number | null): string | null {
  if (n === null) return null
  const attempt = attempts.find((one) => one.n === n)
  if (attempt === undefined) return null
  if (attempt.running) return `try ${n} is under way`
  return attempt.outcome === null ? null : `try ${n}: ${OUTCOME_WORDS[attempt.outcome] ?? attempt.outcome}`
}
