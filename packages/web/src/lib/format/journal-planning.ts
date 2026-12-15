/** Planning, manager actions, the project goal and requirements. */
import { type EventFormatter, line, num, plural, str, strings } from './journal-fields.ts'

/** The manager's actions (`manager.mjs` MANAGER_ACTIONS), as a sentence about the task when there is one. */
function managerWords(action: string | null, task: string | null): string {
  switch (action) {
    case 'note':
      return task ? `The manager wrote a note about ${task}` : 'The manager wrote a note for the workers'
    case 'replan':
      return 'The manager asked the planner to plan again'
    case 'prioritize':
      return task ? `The manager moved ${task} to the front` : 'The manager changed what goes first'
    case 'coach':
      return task ? `The manager asked the coach about ${task}` : 'The manager asked the coach for advice'
    case 'retry':
      return task ? `The manager asked for another try of ${task}` : 'The manager asked for another try'
    case 'park':
      return task ? `The manager set ${task} aside` : 'The manager set a task aside'
    case 'review-check':
      return task
        ? `The manager asked for a review of ${task}’s check`
        : 'The manager asked for a review of a task’s check'
    case 'capacity':
      return 'The manager changed how much work runs at once'
    case 'present-element':
      return 'The manager asked for a preview to be prepared'
    case 'answer':
      return task ? `The manager answered a question about ${task}` : 'The manager answered a question about the run'
    default:
      return `The manager acted${task ? ` on ${task}` : ''}`
  }
}
/** "3 met, 1 partly met, 2 open", from a requirement audit's `counts` (requirement-table.mjs order). */
function requirementCounts(counts: unknown): string {
  const words: [string, string][] = [
    ['works', 'met'],
    ['partly', 'partly met'],
    ['open', 'open'],
    ['wrong', 'broken'],
    ['noTask', 'with no task yet'],
  ]
  const record = typeof counts === 'object' && counts !== null ? (counts as Record<string, unknown>) : {}
  const parts = words.flatMap(([key, label]) => {
    const n = num(record[key])
    return n !== null && n > 0 ? [`${n} ${label}`] : []
  })
  return parts.length > 0 ? parts.join(', ') : 'no requirement to check'
}

export const planningEvents = {
  'plan.result': ({ event }) =>
    line(
      'planning',
      `The planner ${num(event.admitted) ? `admitted ${plural(num(event.admitted) ?? 0, 'task', 'tasks')}` : 'proposed nothing new'}${num(event.rejected) ? `, ${num(event.rejected)} not admitted` : ''}`,
    ),
  'manager.result': ({ event }) =>
    line(
      'planning',
      `The manager's review ${num(event.n) ?? ''} finished${event.state === 'undetermined' ? ' without a verdict' : ''}`,
    ),
  'manager.action': ({ event, task }) =>
    line('planning', `${managerWords(str(event.action), task)}${event.applied === false ? ' (not applied)' : ''}`),
  'audit.result': ({ event }) =>
    line('planning', `The project review finished: ${str(event.verdict) ?? str(event.result) ?? 'no verdict'}`),
  'goal.check': ({ event }) =>
    line('planning', `Goal check: ${event.state === 'pass' ? 'met' : `not met (${str(event.detail) ?? 'no detail'})`}`),
  'goal.met': () => line('planning', 'The goal is met', 'ok'),
  'mission.check': ({ event }) =>
    line(
      'planning',
      `The requirements check ${event.passed === true ? 'passed' : 'did not pass'}`,
      event.passed === true ? 'ok' : 'warn',
    ),
  'area.changed': ({ event }) => {
    const names = strings(event.names)
    return {
      group: 'planning',
      text: `The project’s areas were set${names.length > 0 ? `: ${names.join(', ')}` : ''}`,
      tone: 'mute',
    }
  },
  'task.area': ({ event, task }) => {
    const area = str(event.area)
    return {
      group: 'planning',
      text: area ? `${task ?? 'A task'} belongs to area ${area}` : `${task ?? 'A task'} no longer belongs to an area`,
      tone: 'mute',
    }
  },
  'audit.requirements': ({ event }) => ({
    group: 'planning',
    text: `The work was checked against the requirements: ${requirementCounts(event.counts)}`,
    tone: 'mute',
  }),
  'audit.requirements.refused': ({ event }) => ({
    group: 'planning',
    text: `The requirements check could not use what it found about requirement ${str(event.requirement) ?? '?'}`,
    tone: 'warn',
  }),
  'requirement.linked': ({ event, task }) => ({
    group: 'planning',
    text: `${task ?? 'A task'} was linked to requirement ${str(event.requirement) ?? '?'}`,
    tone: 'mute',
  }),
  'requirement.unlinked': ({ event, task }) => ({
    group: 'planning',
    text: `${task ?? 'A task'} is no longer linked to requirement ${str(event.requirement) ?? '?'}`,
    tone: 'mute',
  }),
  'requirement.link.refused': ({ event, task }) => ({
    group: 'planning',
    text: `${task ?? 'A task'} could not be linked to requirement ${str(event.requirement) ?? '?'}`,
    tone: 'warn',
  }),
  'plan.claim': ({ event }) => {
    const gaps = strings(event.gaps).length
    return event.decision === 'asked'
      ? { group: 'questions', text: 'The planner says the goal is met; a person is asked to confirm', tone: 'warn' }
      : {
          group: 'planning',
          text: `The planner said the goal is met, but ${plural(gaps, 'requirement is', 'requirements are')} not; it was asked to plan again`,
          tone: 'mute',
        }
  },
  'plan.refused': ({ event }) => ({
    group: 'planning',
    text: `None of the planner’s ${plural(num(event.count) ?? 0, 'task', 'tasks')} could be admitted`,
    tone: 'warn',
  }),
  'task.parked': ({ event }) => {
    const until = str(event.until)
    return {
      group: 'supervisor',
      text: `The manager deferred this task to its next review; it stays ready to start`,
      tone: 'mute',
      ...(until ? { detail: `until ${until}` } : {}),
    }
  },
  'task.unparked': () => ({
    group: 'supervisor',
    text: 'The manager’s deferral of this task ended; it may start again',
    tone: 'mute',
  }),
} satisfies Record<string, EventFormatter>
