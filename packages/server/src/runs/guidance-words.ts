/**
 * What a worker itself said about the operator's messages it was given during its try (follow-up item 4,
 * GDN-1): the sentences of its own messages, after a message was delivered, that name it — by its id
 * (`G2`), its try code, or as the operator's guidance. Quoted as written (the transcript's texts are already
 * masked), with the event they come from, so the Task page can quote them and link to that place. This
 * never judges whether the message was followed: the page shows the worker's words, nothing else. Pure.
 */
import type { AgentEvent, EventOf, GuidanceWords } from '@ratchet-ui/shared'

/** How the operator's message begins in a transcript (Ratchet's `inbox.mjs` guidanceText). */
const DELIVERED = /^Guidance from the operator \((G[1-9]\d{0,8})\)\.(?: Try code: ([0-9A-Z]{4}-[0-9A-Z]{4})\.)?/
/** Words that name the operator's guidance without its id. */
const NAMES_GUIDANCE = /\b(guidance|operator)\b/i
/** The most sentences quoted for one message: the first, and the last ones (where a worker reports). */
export const QUOTES_MAX = 3
/** The longest quoted sentence; longer ones are cut at a word with an ellipsis. */
const QUOTE_MAX_CHARS = 320

type Message = EventOf<'message'>

/** The sentences of a text, as a reader would split them: at a full stop, a question or an exclamation, or a line. */
export function sentences(text: string): string[] {
  return text
    .split(/\n+/)
    .flatMap((line) => line.split(/(?<=[.!?])\s+(?=[^\s])/))
    .map((sentence) => sentence.replace(/^[\s>*#-]+/, '').trim())
    .filter((sentence) => sentence !== '')
}

function clip(text: string): string {
  if (text.length <= QUOTE_MAX_CHARS) return text
  const cut = text.slice(0, QUOTE_MAX_CHARS)
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), QUOTE_MAX_CHARS - 40))}…`
}

/** For each message delivered in this run, the worker's sentences that name it, oldest first. */
export function guidanceWords(events: readonly AgentEvent[]): GuidanceWords['words'] {
  const found = new Map<string, { code: string | null; quotes: { eventId: string; text: string }[] }>()
  /** The ids delivered so far, newest last: a sentence that names no id is about the newest. */
  const delivered: string[] = []
  for (const event of events) {
    if (event.kind !== 'message') continue
    const message = event as Message
    if (message.origin === 'operator') {
      const head = DELIVERED.exec(message.text)
      if (head === null || head[1] === undefined) continue
      if (!found.has(head[1])) found.set(head[1], { code: head[2] ?? null, quotes: [] })
      delivered.push(head[1])
      continue
    }
    if (message.role !== 'assistant' || message.origin !== 'model' || delivered.length === 0) continue
    for (const sentence of sentences(message.text)) {
      const named = delivered.filter((id) => {
        const entry = found.get(id)
        return new RegExp(`\\b${id}\\b`).test(sentence) || (entry?.code != null && sentence.includes(entry.code))
      })
      const about = named.length > 0 ? named : NAMES_GUIDANCE.test(sentence) ? [delivered.at(-1) as string] : []
      for (const id of about) found.get(id)?.quotes.push({ eventId: message.id, text: clip(sentence) })
    }
  }
  return [...found].map(([guidanceId, { quotes }]) => {
    const shown = quotes.length <= QUOTES_MAX ? quotes : [quotes[0], ...quotes.slice(-(QUOTES_MAX - 1))]
    return {
      guidanceId,
      quotes: shown.filter((quote) => quote !== undefined),
      more: quotes.length - shown.length,
    }
  })
}
