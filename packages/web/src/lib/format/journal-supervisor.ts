/** Cycles, holds, liveness and notifications. */
import { HOLD_WORDS, type HoldKind, NOTICE_WORDS, type NoticeKind } from '@ratchet-ui/shared'
import { type EventFormatter, inList, line, num, plural, roleWords, str } from './journal-fields.ts'

/** Why a cycle was cut short (`tick.stopped`). */
function stopReasonWords(reason: string | null): string {
  if (reason === null) return 'no reason given'
  if (reason === 'halt') return 'all work was stopped'
  if (reason === 'operator-edit') return 'a record was edited by hand'
  if (reason === 'integrity') return "ratchet's records were changed from outside"
  if (reason.startsWith('signal:')) return `its process was ended (${reason.slice(7)})`
  return reason
}

export const supervisorEvents = {
  'tick.start': ({ event }) => line('supervisor', `Cycle ${num(event.tick) ?? ''} started`),
  'tick.end': ({ event }) => {
    const tries = num(event.attempts) ?? 0
    return line(
      'supervisor',
      `Cycle ${num(event.tick) ?? ''} ended${tries > 0 ? ` after ${plural(tries, 'try', 'tries')}` : ''}`,
    )
  },
  'tick.idle': ({ event }) => line('supervisor', `Cycle ${num(event.tick) ?? ''} found nothing to start`),
  'tick.skipped': ({ event }) =>
    line(
      'supervisor',
      `Cycle ${num(event.tick) ?? ''} skipped: the run is ${event.reason === 'halt' ? 'stopped' : 'paused'}`,
    ),
  'tick.stopped': ({ event }) =>
    line(
      'supervisor',
      `Cycle ${num(event.tick) ?? ''} was stopped part-way: ${stopReasonWords(str(event.reason))}`,
      'warn',
    ),
  'tick.error': ({ event }) =>
    line('supervisor', `Cycle ${num(event.tick) ?? ''} hit an error: ${str(event.message) ?? 'unknown'}`, 'bad'),
  'lock.busy': () => line('supervisor', 'A cycle could not start: another process held the lock', 'warn'),
  halt: ({ event }) => line('supervisor', `All work was stopped: “${str(event.reason) ?? 'no reason given'}”`, 'bad'),
  unhalt: () => line('supervisor', 'Work may start again', 'ok'),
  hold: ({ event }) => {
    const kind = inList(HOLD_WORDS, event.kind) as HoldKind | null
    return line(
      'supervisor',
      `New work is held: ${kind ? HOLD_WORDS[kind] : (str(event.reason) ?? 'no reason given')}`,
      'warn',
    )
  },
  'hold.cleared': () => line('supervisor', 'New work is no longer held', 'ok'),
  notice: ({ event }) => {
    const kind = inList(NOTICE_WORDS, event.kind) as NoticeKind | null
    return line(
      'supervisor',
      `For your information: ${kind ? NOTICE_WORDS[kind] : (str(event.reason) ?? NOTICE_WORDS.unknown)}`,
    )
  },
  'notice.cleared': () => line('supervisor', 'A notice was cleared'),
  'integrity.violation': () =>
    line('supervisor', "Ratchet's records were changed from outside; it stopped to be safe", 'bad'),
  'operator.restored': ({ event }) =>
    line(
      'supervisor',
      `A hand edit of ${str(event.path) ?? 'a record'} was set aside and Ratchet's own copy put back`,
      'warn',
    ),
  'recover.crash': ({ tryOf }) => line('tries', `Recovered ${tryOf} after a crash`, 'warn'),
  'hold.probe': ({ event }) =>
    line(
      'supervisor',
      `Checked whether the machine problem is gone: ${event.ok === true ? 'it is' : 'not yet'}`,
      event.ok === true ? 'ok' : 'warn',
    ),
  notify: ({ event }) =>
    line(
      'supervisor',
      event.state === 'pass' ? 'Your notification command was run' : 'Your notification command did not work',
      event.state === 'pass' ? 'mute' : 'warn',
    ),
  'sentinel.unexplained': ({ event }) =>
    line(
      'supervisor',
      `The run was ${event.sentinel === 'HALT' ? 'stopped' : 'paused'} from outside Ratchet, with no command recorded`,
      'warn',
    ),
  'halt.reported': ({ event }) => ({
    group: 'supervisor',
    text: `All work is still stopped: “${str(event.reason) ?? 'no reason given'}”`,
    tone: 'bad',
  }),
  'run.stalled': ({ event }) => {
    const ready = num(event.ready) ?? 0
    return {
      group: 'supervisor',
      text: `Nothing has moved for a while, though ${plural(ready, 'task is', 'tasks are')} ready to start`,
      tone: 'warn',
    }
  },
  'run.lingered': ({ event, task }) => ({
    group: 'tries',
    text: `${roleWords(str(event.role))}${task ? ` on ${task}` : ''} kept running after its last word and was stopped`,
    tone: 'warn',
  }),
} satisfies Record<string, EventFormatter>
