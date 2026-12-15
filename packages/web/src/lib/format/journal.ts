/**
 * Ratchet's journal in words (PRODUCT ACT-1): one sentence per event, never an internal term in the
 * primary text, the raw type kept for the technical line. Runs of idle cycles collapse into one line that
 * says how long and why (F20). Pure; codes come in, words go out, using the tables of `@ratchet-ui/shared`.
 */
import { HOLD_WORDS, type HoldKind, type JournalEvent } from '@ratchet-ui/shared'
import { checkEvents } from './journal-checks.ts'
import {
  type EventFormatter,
  type EventLine,
  type EventTone,
  inList,
  line,
  num,
  plural,
  str,
} from './journal-fields.ts'
import { operatorEvents } from './journal-operator.ts'
import { planningEvents } from './journal-planning.ts'
import { qualityEvents } from './journal-quality.ts'
import { resourceEvents } from './journal-resources.ts'
import { supervisorEvents } from './journal-supervisor.ts'
import { taskEvents } from './journal-tasks.ts'
import { formatDuration } from './time.ts'

export { EVENT_GROUP_WORDS, type EventGroup, type EventLine, type EventTone } from './journal-fields.ts'

const formats: Readonly<Record<string, EventFormatter>> = {
  ...supervisorEvents,
  ...taskEvents,
  ...operatorEvents,
  ...planningEvents,
  ...checkEvents,
  ...resourceEvents,
  ...qualityEvents,
}

/** Product discovery's events (`discovery.mjs` `save(…, '<event>')`), with their tone. */
function discoveryWords(event: JournalEvent): [string, EventTone] {
  const id = str(event.id)
  switch (event.type.slice('discovery.'.length)) {
    case 'started':
      return ['Product discovery started from the client’s brief', 'mute']
    case 'answered':
      return [`A product question was answered${id ? ` (${id})` : ''}`, 'mute']
    case 'proposed':
      return ['A draft of the product plan was proposed for your review', 'warn']
    case 'approved':
      return ['The product plan was approved; it is now the goal', 'ok']
    case 'presented':
      return [`A preview${id ? ` of ${id}` : ''} is ready for your review`, 'warn']
    case 'reviewed':
      return event.decision === 'accepted'
        ? [`The preview${id ? ` of ${id}` : ''} was accepted`, 'ok']
        : [`The preview${id ? ` of ${id}` : ''} was sent back for changes`, 'warn']
    default:
      return [`Product discovery: ${event.type.slice('discovery.'.length).replaceAll('.', ' ')}`, 'mute']
  }
}

/** Resolve one known event. Unknown future types remain visible in the technical feed. */
export function eventLine(event: JournalEvent): EventLine {
  const task = str(event.taskId)
  const attempt = num(event.attempt)
  const formatter = Object.hasOwn(formats, event.type) ? formats[event.type] : undefined
  const words = formatter
    ? formatter({
        event,
        task,
        tryOf: task ? `try ${attempt ?? '?'} of ${task}` : `try ${attempt ?? '?'}`,
        by: str(event.by),
        id: str(event.id),
        n: num(event.n),
      })
    : event.type.startsWith('discovery.')
      ? line('planning', ...discoveryWords(event))
      : line('other', event.type)
  const { group, text, tone } = words
  return {
    seq: event.seq,
    ts: event.ts,
    type: event.type,
    taskId: task,
    group,
    tone,
    actor: words.actor ?? null,
    detail: event.type === 'human.action' && event.action === 'config' ? str(event.key) : (words.detail ?? null),
    // Operator actions follow the actor name. Task ids retain their original case.
    text:
      group === 'operator' || (task !== null && text.startsWith(task))
        ? text
        : text.charAt(0).toUpperCase() + text.slice(1),
  }
}

/** A row of the feed: one event, or a run of idle cycles collapsed into one line. */
export type FeedRow =
  | { kind: 'event'; key: string; line: EventLine }
  | {
      kind: 'idle'
      key: string
      cycles: number
      from: string
      to: string
      reason: string
      firstSeq: number
      lastSeq: number
    }

const IDLE_TYPES = new Set(['tick.start', 'tick.idle', 'tick.skipped'])

/**
 * Collapse every run of idle cycles (a cycle that started and found nothing, or was skipped) into one row
 * that says how many, for how long and why. A cycle that did work keeps its own lines.
 */
export function feedRows(events: readonly JournalEvent[]): FeedRow[] {
  const rows: FeedRow[] = []
  let run: JournalEvent[] = []
  // `tick.idle` says no why: what was in force while the cycles idled does (a hold, a spent budget).
  let held: HoldKind | 'other' | null = null
  let budgetSpent = false
  const remember = (event: JournalEvent) => {
    if (event.type === 'hold') held = (inList(HOLD_WORDS, event.kind) as HoldKind | null) ?? 'other'
    else if (event.type === 'hold.cleared') held = null
    else if (event.type === 'budget.block') budgetSpent = true
    else if (event.type === 'attempt.start') budgetSpent = false
  }
  const flush = () => {
    const cycles = run.filter((e) => e.type === 'tick.idle' || e.type === 'tick.skipped').length
    if (cycles >= 1) {
      const first = run[0] as JournalEvent
      const last = run[run.length - 1] as JournalEvent
      const skipped = run.find((e) => e.type === 'tick.skipped')
      const reason = skipped
        ? skipped.reason === 'halt'
          ? 'the run was stopped'
          : 'the run was paused'
        : held !== null
          ? `new work was held${held === 'other' ? '' : `: ${HOLD_WORDS[held]}`}`
          : budgetSpent
            ? 'today’s limit for cloud models was reached'
            : 'nothing could start'
      rows.push({
        kind: 'idle',
        key: `idle-${first.seq}`,
        cycles,
        from: first.ts,
        to: last.ts,
        reason,
        firstSeq: first.seq,
        lastSeq: last.seq,
      })
    } else {
      for (const event of run) rows.push({ kind: 'event', key: String(event.seq), line: eventLine(event) })
    }
    run = []
  }
  for (let i = 0; i < events.length; i++) {
    const event = events[i] as JournalEvent
    if (IDLE_TYPES.has(event.type)) {
      // A tick.start belongs to the idle run only when its cycle ends idle or skipped.
      if (event.type === 'tick.start') {
        const next = events[i + 1]
        if (next && (next.type === 'tick.idle' || next.type === 'tick.skipped')) {
          run.push(event)
          continue
        }
        flush()
        rows.push({ kind: 'event', key: String(event.seq), line: eventLine(event) })
        continue
      }
      run.push(event)
      continue
    }
    flush()
    remember(event)
    rows.push({ kind: 'event', key: String(event.seq), line: eventLine(event) })
  }
  flush()
  return rows
}

/** "Idle for 16 min, 166 cycles: nothing could start." */
export function idleWords(row: Extract<FeedRow, { kind: 'idle' }>): string {
  const ms = Date.parse(row.to) - Date.parse(row.from)
  const length = Number.isFinite(ms) && ms >= 60_000 ? `for ${formatDuration(ms)}, ` : ''
  return `Idle ${length}${plural(row.cycles, 'cycle', 'cycles')}: ${row.reason}`
}
