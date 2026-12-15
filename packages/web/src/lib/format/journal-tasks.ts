/** Task admission, attempts, reviewer results and changes to the scope. */
import {
  KILL_REASON_WORDS,
  type KillReason,
  type Outcome,
  TASK_STATUS_WORDS,
  type TaskStatus,
  tryWords,
} from '@ratchet-ui/shared'
import { type EventFormatter, inList, line, num, plural, str } from './journal-fields.ts'
import { formatDuration } from './time.ts'

function statusWords(status: unknown): string {
  const s = inList(TASK_STATUS_WORDS, status) as TaskStatus | null
  return s ? TASK_STATUS_WORDS[s] : String(status ?? 'unknown')
}
/** Why a run monitor stopped a try (`attempt.kill`). */
function killWords(reason: string | null): string {
  if (reason === 'aborted') return 'interrupted (paused or stopped)'
  const known = inList(KILL_REASON_WORDS, reason) as KillReason | null
  return known ? KILL_REASON_WORDS[known] : 'by a run monitor'
}

export const taskEvents = {
  'task.created': ({ event, task }) =>
    line(
      'planning',
      `${task ?? 'A task'} was created${event.origin ? ` by the ${String(event.origin) === 'human' ? 'operator' : String(event.origin)}` : ''}`,
    ),
  'task.contract': ({ event, task }) =>
    event.result === 'admitted'
      ? line('planning', `${task} was admitted: its check fails today, as it should`, 'ok')
      : line('planning', `${task} was not admitted: ${str(event.result) ?? 'its check could not be used'}`, 'warn'),
  'task.status': ({ event, task }) => line('tries', `${task}: ${statusWords(event.from)} → ${statusWords(event.to)}`),
  'attempt.start': ({ tryOf }) => line('tries', `${tryOf[0]?.toUpperCase()}${tryOf.slice(1)} started`, 'run'),
  'attempt.kill': ({ event, tryOf }) =>
    line('tries', `${tryOf[0]?.toUpperCase()}${tryOf.slice(1)} was stopped: ${killWords(str(event.reason))}`, 'warn'),
  'attempt.end': ({ event, tryOf }) => {
    const outcome = (str(event.outcome) as Outcome | null) ?? null
    const words = tryWords({ outcome, killReason: (str(event.killReason) as never) ?? null })
    const ms = num(event.ms)
    return line(
      'tries',
      `${tryOf[0]?.toUpperCase()}${tryOf.slice(1)} ended${ms !== null ? ` after ${formatDuration(ms)}` : ''}: ${words}`,
      // Held for review, stopped from outside or waiting for its test files is not a failure of the change.
      outcome === 'accepted' || outcome === 'satisfied'
        ? 'ok'
        : outcome === 'verify-held' || outcome === 'aborted' || outcome === 'check-missing'
          ? 'warn'
          : 'bad',
    )
  },
  'gate.result': ({ event, tryOf }) =>
    line(
      'tries',
      `${tryOf}: the task's check ${event.result === 'pass' ? 'passed' : 'did not pass'}`,
      event.result === 'pass' ? 'ok' : 'bad',
    ),
  'gate.tamper': ({ tryOf }) => line('tries', `${tryOf} changed the tests it is judged by; they were put back`, 'warn'),
  'gate.strays': ({ tryOf }) => line('tries', `${tryOf} left files outside its scope`, 'warn'),
  'verify.result': ({ event, tryOf }) => {
    const decision = str(event.decision)
    const words: Record<string, string> = {
      verified: 'the reviewer found nothing wrong',
      'verify-fail': 'the reviewer found a case the change gets wrong',
      objection: 'the reviewer objected',
      undetermined: 'the review could not decide',
      unsampled: 'not reviewed this time',
    }
    return line('tries', `${tryOf}: ${words[decision ?? ''] ?? 'reviewed'}`, decision === 'verified' ? 'ok' : 'warn')
  },
  'coach.result': ({ tryOf }) => line('tries', `${tryOf}: the coach wrote advice for the next try`),
  'readmit.reused': ({ event, tryOf }) => line('tries', `${tryOf} starts from try ${num(event.from) ?? '?'}'s work`),
  'integrate.result': ({ task }) => line('tries', `${task}'s change was added to the finished work`, 'ok'),
  trespass: ({ event, task }) =>
    line(
      'tries',
      `The ${str(event.role) ?? 'agent'}${task ? ` on ${task}` : ''} was stopped: it named ${(event.patterns as { label?: string }[] | undefined)?.[0]?.label ?? "ratchet's own records"}`,
      'bad',
    ),
  'trespass.refused': ({ event, task }) =>
    line(
      'tries',
      `The ${str(event.role) ?? 'agent'}${task ? ` on ${task}` : ''} was refused a call that named ${(event.patterns as { label?: string }[] | undefined)?.[0]?.label ?? "ratchet's own records"}, and works on`,
      'warn',
    ),
  'testfix.result': ({ event, task }) =>
    line('tries', `${task}: a repair to its test was ${str(event.result) ?? 'considered'}`),
  'testfix.applied': ({ task }) => line('tries', `${task}: its test was repaired`, 'ok'),
  'sizing.result': ({ event, task }) => line('planning', `${task}: sized as ${str(event.verdict) ?? 'unknown'}`),
  'checkreview.result': ({ event, task }) => {
    const confirmed = Array.isArray(event.confirmed) && event.confirmed.length > 0
    return line(
      'tries',
      `${task ?? 'A task'}’s own check was reviewed: ${confirmed ? 'a problem in it was confirmed' : 'no problem in it was confirmed'}`,
      confirmed ? 'warn' : 'mute',
    )
  },
  'guidance.briefed': ({ event, tryOf }) => {
    const count = Array.isArray(event.guidanceIds) ? event.guidanceIds.length : 1
    return line('tries', `${tryOf} started with ${plural(count, 'guidance message', 'guidance messages')} in its brief`)
  },
  'guidance.delivered': ({ tryOf }) => line('tries', `${tryOf} received guidance while it worked`),
  'guidance.cleared': ({ task }) => line('supervisor', `Guidance to ${task ?? 'a task'} was withdrawn`),
  'task.deps': ({ event, task }) => {
    const added = Array.isArray(event.added) ? event.added.filter((d) => typeof d === 'string') : []
    return line('planning', `${task ?? 'A task'} now also waits for ${added.join(', ') || 'another task'}`)
  },
  'task.entry': ({ event, task }) => {
    const state = str(event.state)
    return line(
      'tries',
      `${task ?? 'A task'}: the check that it can start ${state === 'pass' ? 'passed' : state === 'fail' ? 'failed' : 'could not be decided'}`,
      state === 'pass' ? 'ok' : state === 'fail' ? 'bad' : 'warn',
    )
  },
  'task.contract.given': ({ task, by }) => ({
    group: 'operator',
    text: `gave ${task ?? 'a task'} its test files`,
    tone: 'mute',
    actor: by,
  }),
} satisfies Record<string, EventFormatter>
