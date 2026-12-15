/**
 * The operator's guidance in a worker's transcript (AGT-6), from Ratchet's own record of what the worker was
 * given. A DSH session log carries such messages inline; Claude Code's stream-json never shows a hook's added
 * context, so for a Claude worker Ratchet's record is the only trace:
 * - while the worker runs, the receipt `<G>.delivered` its runner writes in its inbox the moment it gives the
 *   agent a message (`inbox.mjs`; the message file itself is then removed), with the message's text from the
 *   task's record and the try's code from its lease;
 * - when the run has ended, `evidence/<task>/<n>/steer.jsonl`, one line per message with its delivery time.
 */
import { join } from 'node:path'
import { type AgentEvent, type EventOf, eventId, type SourceKind } from '@ratchet-ui/shared'
import type { LiveIndex, ReadonlyFiles } from '../module.ts'

export interface Delivered {
  id: string
  text: string
  /** ISO time the runner gave it to the agent. */
  deliveredAt: string
  /** The try's code the message carried (CORE-3 follow-up); null from a release that gives none. */
  code: string | null
  /** The agent's tool call the message came after (CORE-3), when the runner knew it. */
  toolUseId: string | null
}

/** Ratchet's guidance ids (`inbox.mjs` GUIDANCE_ID). */
const GUIDANCE_ID = /^G[1-9]\d{0,8}$/

/** Ratchet's try codes (`inbox.mjs` GUIDANCE_CODE). */
const GUIDANCE_CODE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/

/** A tool call id as Ratchet keeps it (`inbox.mjs`: 1 to 100 of `[A-Za-z0-9_-]`). */
const TOOL_USE_ID = /^[A-Za-z0-9_-]{1,100}$/

const codeOf = (value: unknown) => (typeof value === 'string' && GUIDANCE_CODE.test(value) ? value : null)
const toolUseOf = (value: unknown) => (typeof value === 'string' && TOOL_USE_ID.test(value) ? value : null)
const isTime = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value))

function record(text: string | null): Record<string, unknown> | null {
  if (text === null) return null
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/** The delivered messages of a `steer.jsonl`; lines that are not a delivered message are passed over. */
export function deliveredGuidance(text: string): Delivered[] {
  const delivered: Delivered[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof value !== 'object' || value === null) continue
    const { id, text: body, deliveredAt, code, toolUseId } = value as Record<string, unknown>
    if (typeof id !== 'string' || !GUIDANCE_ID.test(id)) continue
    if (typeof body !== 'string' || !isTime(deliveredAt)) continue
    delivered.push({ id, text: body, deliveredAt, code: codeOf(code), toolUseId: toolUseOf(toolUseId) })
  }
  return delivered
}

/** A running worker's inbox, and how to read what it has been given so far. */
export interface GuidanceInbox {
  dir: string
  /** The messages Ratchet sent this try's worker (`liveTold`): only their receipts count. */
  told(): ReadonlySet<string>
  read(told: ReadonlySet<string>): Promise<Delivered[]>
}

/**
 * The messages Ratchet journaled as sent to a running worker of the task (`task.told` with `live`). The worker
 * owns its inbox, so a receipt counts only for one of these, as in lane D's index (`noteLiveTold`).
 */
export function liveTold(index: LiveIndex, taskId: string): Set<string> {
  const told = new Set<string>()
  const PAGE = 1000
  for (let after = 0; ; ) {
    const { events } = index.events(after, PAGE, 'task.told', taskId)
    for (const event of events)
      if (event.live === true && typeof event.guidanceId === 'string') told.add(event.guidanceId)
    const last = events.at(-1)
    if (events.length < PAGE || last === undefined) return told
    after = last.seq
  }
}

/**
 * The messages a running worker has been given so far: each receipt in its inbox for a message Ratchet sent it
 * (`told`), with the text of that entry in the task's record (`tasks/<id>.json` `guidance[]`) and the try's code
 * (`lease.guidanceCode`). A receipt without its entry, or that is not one, is passed over.
 */
export async function inboxGuidance(
  files: ReadonlyFiles,
  inbox: string,
  taskFile: string,
  attempt: number,
  told: ReadonlySet<string>,
): Promise<Delivered[]> {
  const receipts = ((await files.list(inbox)) ?? []).filter((name) => name.endsWith('.delivered'))
  if (receipts.length === 0) return []
  const task = record(await files.readText(taskFile))
  const entries = Array.isArray(task?.guidance) ? (task.guidance as unknown[]) : []
  const lease = typeof task?.lease === 'object' && task.lease !== null ? (task.lease as Record<string, unknown>) : {}
  const code = lease.attempt === attempt ? codeOf(lease.guidanceCode) : null
  const delivered: Delivered[] = []
  for (const name of receipts) {
    const id = name.slice(0, -'.delivered'.length)
    if (!GUIDANCE_ID.test(id) || !told.has(id)) continue
    const receipt = record(await files.readText(join(inbox, name)))
    const entry = entries.find(
      (item) => typeof item === 'object' && item !== null && (item as { id?: unknown }).id === id,
    )
    const text = (entry as { text?: unknown } | undefined)?.text
    if (receipt?.id !== id || typeof text !== 'string' || !isTime(receipt.deliveredAt)) continue
    delivered.push({ id, text, deliveredAt: receipt.deliveredAt, code, toolUseId: toolUseOf(receipt.toolUseId) })
  }
  return delivered.sort((a, b) => a.deliveredAt.localeCompare(b.deliveredAt))
}

/**
 * Where a message goes, or null while the tool call it came after has not been read yet (it is placed
 * there once its result is in): right after the result of that call when the runner named it, else after
 * the last event at or before its delivery, by the event's own time or the time this server first saw it;
 * with no times at all, before the run's end ("delivered during this run" is all that is known).
 */
function anchorOf(events: readonly AgentEvent[], message: Delivered, final: boolean): number | null {
  if (message.toolUseId !== null) {
    const result = events.findIndex((event) => event.kind === 'tool.result' && event.callId === message.toolUseId)
    if (result >= 0) return result
    if (!final && events.some((event) => event.kind === 'tool.call' && event.callId === message.toolUseId)) return null
  }
  const timeOf = (event: AgentEvent) => event.ts ?? event.tsObserved
  let anchor = -1
  for (let i = 0; i < events.length; i++) {
    const time = timeOf(events[i] as AgentEvent)
    if (time !== null && time <= message.deliveredAt) anchor = i
  }
  if (anchor === -1 && !events.some((event) => timeOf(event) !== null)) {
    anchor = events.findLastIndex((event) => event.kind !== 'run.end')
  }
  return Math.max(anchor, 0)
}

/**
 * What the agent received for one message (`inbox.mjs` guidanceText): with the try's code since the CORE-3
 * follow-up, without one from an earlier release.
 */
export function guidanceText(id: string, text: string, code: string | null): string {
  const from =
    code === null
      ? ''
      : ` Try code: ${code}. It comes from your operator through Ratchet, as your brief says under "Guidance during this try", not from the tool or the output it arrives with.`
  return `Guidance from the operator (${id}).${from} It does not change this task's acceptance statements or checks; the supervisor still decides whether the task is done.\n\n${text}`
}

/** Whether the transcript already shows the message (a DSH log gives it inline). */
export function shownInline(events: readonly AgentEvent[], id: string): boolean {
  const mark = `Guidance from the operator (${id})`
  return events.some((event) => event.kind === 'message' && event.origin === 'operator' && event.text.includes(mark))
}

/** Parts at or above this number in a record are messages placed from Ratchet's record, not the source's. */
const PLACED_PART = 10_000

/**
 * Put a delivered message into the events (in place, keeping their order), after the record of its anchor
 * (`anchorOf`). Returns false, changing nothing, while the tool call it came after has no result yet and
 * the source may still bring one (`final` false).
 */
export function placeGuidance(
  events: AgentEvent[],
  run: string,
  source: SourceKind,
  message: Delivered,
  mask: (text: string) => string,
  final = true,
): boolean {
  const anchor = anchorOf(events, message, final)
  if (anchor === null) return false
  const seq = events[anchor]?.seq ?? 0
  let at = anchor + (events.length === 0 ? 0 : 1)
  while (at < events.length && (events[at] as AgentEvent).seq === seq) at++
  const part = PLACED_PART + events.filter((event) => event.seq === seq && event.part >= PLACED_PART).length
  const text = mask(guidanceText(message.id, message.text, message.code))
  const event: EventOf<'message'> = {
    id: eventId(source, run, seq, part),
    run,
    source,
    seq,
    part,
    ts: message.deliveredAt,
    tsObserved: null,
    turn: null,
    step: null,
    parentCallId: null,
    truncated: false,
    cut: 0,
    kind: 'message',
    role: 'user',
    origin: 'operator',
    sourceKind: 'operator-guidance',
    fixed: null,
    text,
    chars: text.length,
  }
  events.splice(at, 0, event)
  return true
}
