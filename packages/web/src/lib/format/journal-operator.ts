/** Operator requests, blocked decisions, journaled acknowledgements and feedback. */
import { type JournalEvent, OPERATOR_ACTION_WORDS, QUESTION_KIND_WORDS, type QuestionKind } from '@ratchet-ui/shared'
import { type EventFormatter, inList, line, num, plural, str, strings } from './journal-fields.ts'

function questionWords(kind: unknown): string {
  const k = inList(QUESTION_KIND_WORDS, kind) as QuestionKind | null
  return k ? QUESTION_KIND_WORDS[k] : 'a question'
}
/** Operator actions (`human.action`). Configuration values are never shown, only which setting changed. */
function operatorWords(event: JournalEvent): string {
  const action = str(event.action) ?? 'an action'
  const task = str(event.taskId)
  const ids = Array.isArray(event.taskIds) ? (event.taskIds as unknown[]).filter((x) => typeof x === 'string') : []
  switch (action) {
    case 'decide':
      return `answered question ${str(event.id) ?? ''}${task ? ` about ${task}` : ''}${event.decision ? ` and chose to ${String(event.decision)}` : ''}`.replace(
        /\s+/g,
        ' ',
      )
    case 'config':
      return event.file === true ? 'replaced the settings file' : 'changed a setting'
    case 'pause':
      return 'paused the run'
    case 'resume':
      return 'resumed the run'
    case 'review.ack':
      return `acknowledged finished work: ${ids.join(', ') || 'all of it'}`
    case 'task.add':
      // "added task add", not "added add": a task id can be any word.
      return ids.length === 0 ? 'added a task' : `added ${ids.length === 1 ? 'task' : 'tasks'} ${ids.join(', ')}`
    case 'task.reject':
      return `withdrew ${task ?? 'a task'}`
    case 'task.retry':
      return `asked for another try of ${task ?? 'a task'}`
    case 'task.replace':
      return `replaced ${task ?? 'a task'} by ${str(event.replacementId) ?? 'another task'}`
    case 'task.drop-check':
      return `dropped check ${str(event.checkId) ?? ''} of ${task ?? 'a task'}`
    case 'task.approve':
      return ids.length === 0
        ? 'approved proposed tasks'
        : `approved ${ids.length === 1 ? 'task' : 'tasks'} ${ids.join(', ')}`
    case 'sync':
      return `brought the main branch in (${str(event.result) ?? 'done'})`
    case 'init':
      return 'set the project up'
    case 'canary':
      return 'tested the reviewer with a planted mistake'
    case 'plan':
      return 'asked the planner for tasks'
    case 'task.hold':
      return `held ${task ?? 'a task'} back`
    case 'task.tell':
      return `sent guidance to ${task ?? 'a task'}`
    case 'task.tell.clear':
      return `withdrew guidance to ${task ?? 'a task'}`
    case 'task.priority':
      return `changed when ${task ?? 'a task'} goes${typeof event.after === 'number' ? ` (priority ${event.after})` : ''}`
    case 'task.edit':
      return `edited ${task ?? 'a task'}`
    case 'task.contract':
      return `gave ${task ?? 'a task'} its test files`
    case 'ruling.add':
      return typeof event.n === 'number' ? `made ruling ${event.n}` : 'made a ruling'
    default:
      return Object.hasOwn(OPERATOR_ACTION_WORDS, action)
        ? (OPERATOR_ACTION_WORDS[action] ?? 'acted')
        : `did what Ratchet calls “${action}”`
  }
}
/** What each command only a person may run vouches for (`vouch.refused`, FLOW.md F24). */
const VOUCH_WORDS: Readonly<Record<string, string>> = {
  trust: 'accept an edit made outside Ratchet',
  'integration adopt': 'bring outside work into the finished work',
  'task drop-check': 'drop a reviewer’s check',
  'flaky confirm': 'call a check flaky',
  'config set': 'loosen a setting that guards the work',
  'config preset': 'loosen a setting that guards the work',
  // NX-24
  'goal approve': 'approve the goal',
  'goal set --approve': 'approve the goal',
  'task edit --accept': 'change what a task is judged against',
  'ruling adopt': 'adopt a ruling',
  'ruling add': 'add a ruling',
}

/** The agent a person-only command was refused to (`vouch.refused`). */
function refusedAgentWords(agent: string | null, by: string | null): string {
  if (agent === 'claude-code') return 'Claude Code'
  if (agent === 'codex') return 'Codex'
  if (agent === 'dsh') return 'A DSH agent'
  if (agent === 'ratchet') return 'One of the run’s own agents'
  if (agent === 'actor' && by !== null) return `An agent (${by})`
  return 'An agent'
}
/** A queued command's own spelling and why it waits or ended, for the secondary line. */
function commandDetail(event: JournalEvent): string | null {
  const command = str(event.command)
  const reason = str(event.reason)
  return command === null ? reason : reason === null ? command : `${command}: ${reason}`
}

export const operatorEvents = {
  'authorization.used': ({ event }) =>
    line('operator', 'used the project’s standing authorization', 'mute', str(event.by) ?? str(event.agent)),
  'vouch.refused': ({ event }) =>
    line(
      'supervisor',
      `${refusedAgentWords(str(event.agent), str(event.by))} was refused: only a person may ${VOUCH_WORDS[str(event.command) ?? ''] ?? 'do that'}`,
      'warn',
    ),
  'escalation.open': ({ event, task }) =>
    line(
      'questions',
      `Question ${str(event.id) ?? ''} opened: ${questionWords(event.kind)}${task ? ` (${task})` : ''}`,
      'warn',
    ),
  'escalation.resolved': ({ event }) => line('questions', `Question ${str(event.id) ?? ''} was resolved`, 'ok'),
  'human.action': ({ event }) => line('operator', operatorWords(event), 'mute', str(event.by) ?? str(event.actor)),
  'note.added': ({ event }) =>
    line(
      'operator',
      `added a note (${plural(num(event.chars) ?? 0, 'character', 'characters')})`,
      'mute',
      str(event.from),
    ),
  'decisions.changed': ({ event }) =>
    line(
      'operator',
      `${event.change === 'add' ? 'added to' : 'rewrote'} the standing decisions (${plural(num(event.chars) ?? 0, 'character', 'characters')})`,
      'mute',
      str(event.by),
    ),
  'lessons.changed': ({ event }) =>
    line(
      'operator',
      `${event.change === 'add' ? 'added to' : 'rewrote'} the lessons for workers (${plural(num(event.chars) ?? 0, 'character', 'characters')})`,
      'mute',
      str(event.by),
    ),
  'task.told': ({ event, task }) =>
    line(
      'operator',
      `sent guidance to ${task ?? 'a task'}${event.live === true ? ' while it works' : ' for its next try'}`,
      'mute',
      str(event.by),
    ),
  'task.edited': ({ event, task }) => {
    const fields = Array.isArray(event.fields) ? event.fields.filter((f) => typeof f === 'string') : []
    return line(
      'operator',
      `edited ${task ?? 'a task'}${fields.length ? `: ${fields.join(', ')}` : ''}`,
      'mute',
      str(event.by),
    )
  },
  'command.queued': ({ event, by }) => ({
    group: 'operator',
    text: 'queued a request for Ratchet',
    tone: 'mute',
    actor: by,
    detail: commandDetail(event),
  }),
  'command.applied': ({ event }) =>
    num(event.code) === 0 || event.code === undefined
      ? { group: 'supervisor', text: 'A queued request was carried out', tone: 'ok', detail: commandDetail(event) }
      : {
          group: 'supervisor',
          text: 'A queued request was carried out with an error',
          tone: 'warn',
          detail: commandDetail(event),
        },
  'command.deferred': ({ event }) => ({
    group: 'supervisor',
    text: 'A queued request waits for a safe moment to be carried out',
    tone: 'mute',
    detail: commandDetail(event),
  }),
  'command.refused': ({ event }) =>
    num(event.code) === 5
      ? {
          group: 'supervisor',
          text: 'A queued request was withdrawn before it was carried out',
          tone: 'mute',
          detail: commandDetail(event),
        }
      : { group: 'supervisor', text: 'A queued request was refused', tone: 'warn', detail: commandDetail(event) },
  'command.interrupted': ({ event }) => ({
    group: 'supervisor',
    text: 'A queued request was cut short; it may be partly done',
    tone: 'bad',
    detail: commandDetail(event),
  }),
  'ruling.proposed': ({ n }) => ({
    group: 'questions',
    text: `Ruling ${n ?? '?'} was proposed; it waits for a person to put it in force`,
    tone: 'warn',
  }),
  'ruling.adopted': ({ n }) => ({ group: 'planning', text: `Ruling ${n ?? '?'} is now in force`, tone: 'ok' }),
  'ruling.rejected': ({ n }) => ({ group: 'planning', text: `Ruling ${n ?? '?'} was turned down`, tone: 'mute' }),
  'feedback.added': ({ by, id }) => ({
    group: 'operator',
    text: `left a remark${id ? ` (${id})` : ''}`,
    tone: 'mute',
    actor: by,
  }),
  'feedback.disposed': ({ event, task, by, id }) => {
    const remark = id ? `remark ${id}` : 'a remark'
    const tasks = strings(event.tasks)
    const text =
      event.as === 'task'
        ? `turned ${remark} into ${tasks.length > 0 ? `${tasks.length === 1 ? 'task' : 'tasks'} ${tasks.join(', ')}` : 'tasks'}`
        : event.as === 'guidance'
          ? `turned ${remark} into guidance${task ? ` for ${task}` : ''}`
          : event.as === 'ruling'
            ? `turned ${remark} into a ruling`
            : `set ${remark} aside with no action`
    return { group: 'operator', text, tone: 'mute', actor: by }
  },
  'escalation.amended': ({ id }) => ({
    group: 'questions',
    text: `Question ${id ?? ''} was brought up to date with newer facts`.replace(/\s+/g, ' '),
    tone: 'warn',
  }),
} satisfies Record<string, EventFormatter>
