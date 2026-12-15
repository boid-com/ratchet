/** Maintainability checks, reviewer follow-ups and protections. */
import { type EventFormatter, num, plural, str, strings } from './journal-fields.ts'

/** What a steward task is for (`steward.task` `kind`, from the finding it was made for). */
function upkeepWords(kind: string | null): string {
  switch (kind) {
    case 'oversize':
      return 'split a file that has grown too long'
    case 'clone':
      return 'remove code that is repeated'
    case 'survivor':
      return 'add a test that catches a planted mistake'
    case 'selector':
      return 'fix how the tests for a change are chosen'
    default:
      return 'look after the code'
  }
}

function measuredWords(caught: number | null, survived: number | null): string | null {
  const total = (caught ?? 0) + (survived ?? 0)
  return caught === null || total === 0
    ? null
    : `${caught} of ${plural(total, 'planted mistake', 'planted mistakes')} caught`
}

export const qualityEvents = {
  'health.measured': ({ event }) => ({
    group: 'supervisor',
    text: `The code’s health was measured: ${plural(num(event.files) ?? 0, 'file', 'files')}, ${plural(num(event.oversize) ?? 0, 'file', 'files')} too long, ${plural(num(event.clones) ?? 0, 'repeated block', 'repeated blocks')}`,
    tone: 'mute',
  }),
  'protection.measured': ({ event }) => {
    const measured = measuredWords(num(event.caught), num(event.survived))
    const path = str(event.path) ?? 'a file'
    return measured
      ? {
          group: 'supervisor',
          text: `How well the tests guard ${path} was measured: ${measured}`,
          tone: num(event.survived) ? 'warn' : 'ok',
        }
      : { group: 'supervisor', text: `How well the tests guard ${path} could not be measured`, tone: 'mute' }
  },
  'task.teeth': ({ event, task }) => {
    const measured = measuredWords(num(event.caught), num(event.survived))
    const whose = task ? `${task}’s check` : 'a task’s check'
    return measured
      ? {
          group: 'planning',
          text: `How well ${whose} catches mistakes was measured: ${measured}`,
          tone: num(event.survived) ? 'warn' : 'ok',
        }
      : { group: 'planning', text: `How well ${whose} catches mistakes could not be measured`, tone: 'mute' }
  },
  'steward.result': ({ event }) => {
    const findings = num(event.findings) ?? 0
    const made = strings(event.minted).length
    return {
      group: 'planning',
      text: `The code upkeep looked at the finished work: ${plural(findings, 'thing', 'things')} to improve, ${plural(made, 'task', 'tasks')} made`,
      tone: 'mute',
    }
  },
  'steward.task': ({ event, task }) =>
    event.admitted === false
      ? { group: 'planning', text: `A task to ${upkeepWords(str(event.kind))} was not admitted`, tone: 'mute' }
      : { group: 'planning', text: `${task ?? 'A task'} was made to ${upkeepWords(str(event.kind))}`, tone: 'mute' },
  'task.deferred': ({ event, task }) => {
    const followUp = str(event.followUp) ?? 'a follow-up task'
    const about = task ?? 'a task'
    return event.joined === true
      ? {
          group: 'planning',
          text: `A further case the reviewer found in ${about} joined follow-up task ${followUp}`,
          tone: 'warn',
        }
      : event.observation === true
        ? {
            group: 'planning',
            text: `An observation the reviewer made about ${about} became follow-up task ${followUp}`,
            tone: 'warn',
          }
        : {
            group: 'planning',
            text: `A case the reviewer found in ${about} became follow-up task ${followUp}`,
            tone: 'warn',
          }
  },
  'task.lint': ({ event, task }) => {
    const problems = Array.isArray(event.problems) ? event.problems.length : 0
    const refused = event.mode === 'reject' || event.mode === 'refuse'
    const found = plural(problems, 'problem', 'problems')
    return refused
      ? {
          group: 'planning',
          text: `${task ?? 'A task'} was not admitted: ${found} in how it is written`,
          tone: 'warn',
        }
      : {
          group: 'planning',
          text: `${task ?? 'A task'} has ${found} in how it is written; it was admitted anyway`,
          tone: 'warn',
        }
  },
} satisfies Record<string, EventFormatter>
