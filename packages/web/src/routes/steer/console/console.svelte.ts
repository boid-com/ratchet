/**
 * The operator console in the browser (WP G4 = B8): one conversation, live through the `console` topic (a
 * snapshot, then `event` frames that add a message or change a proposal's state or the session's), and the
 * REST calls that talk to it. The list of conversations is a REST read.
 */
import {
  type Change,
  type Command,
  CommandSchema,
  type ConsoleConversation,
  ConsoleConversationSchema,
  ConsoleEventSchema,
  type ConsoleMessage,
  type ConsoleSession,
  ConsoleSessionsSchema,
  parse,
} from '@ratchet-ui/shared'
import * as v from 'valibot'
import { api } from '../../../lib/live/api.ts'
import { type FrameTarget, type LiveClient, live } from '../../../lib/live/client.svelte.ts'
import type { DeltaResult } from '../../../lib/live/project.svelte.ts'

export class ConversationStore implements FrameTarget {
  readonly projectId: string
  readonly sessionId: string
  status = $state<'loading' | 'ready' | 'error' | 'gone'>('loading')
  problem = $state<string | null>(null)
  session = $state.raw<ConsoleSession | null>(null)
  messages = $state.raw<ConsoleMessage[]>([])
  rev = -1

  constructor(projectId: string, sessionId: string) {
    this.projectId = projectId
    this.sessionId = sessionId
  }

  applySnapshot(rev: number, data: unknown): boolean {
    const conversation = parse(ConsoleConversationSchema, data)
    if (conversation === null) {
      this.fail('The server sent a conversation this page cannot read.')
      return false
    }
    this.session = conversation.session
    this.messages = conversation.messages
    this.rev = rev
    this.status = 'ready'
    return true
  }

  applyDelta(_rev: number, _changes: Change[]): DeltaResult {
    return 'duplicate'
  }

  applyEvents(events: unknown[]): void {
    let changed: Map<string, ConsoleMessage> | undefined
    for (const raw of events) {
      const event = parse(ConsoleEventSchema, raw)
      if (event === null) continue
      if (event.type === 'session') {
        this.session = event.session
        continue
      }
      changed ??= new Map(this.messages.map((message) => [message.id, message]))
      changed.set(event.message.id, event.message)
    }
    // One immutable publication per received batch, including out-of-order updates.
    if (changed) this.messages = [...changed.values()].sort((a, b) => a.seq - b.seq)
  }

  fail(message: string): void {
    this.status = 'error'
    this.problem = message
  }

  end(reason: string): void {
    this.status = 'gone'
    this.problem = reason
  }
}

/** Hold one conversation's topic while the calling component lives; follows changing ids. */
export function useConversation(
  ids: () => { project: string; session: string } | null,
  client: LiveClient = live,
): { readonly current: ConversationStore | null; retry(): void } {
  let store = $state.raw<ConversationStore | null>(null)
  /** Bumped by `retry`: the topic is let go and taken again, which asks the server for it afresh. */
  let attempt = $state(0)
  $effect.pre(() => {
    const target = ids()
    void attempt
    if (target === null) {
      store = null
      return
    }
    const handle = client.topic(
      { k: 'console', p: target.project, session: target.session },
      () => new ConversationStore(target.project, target.session),
    )
    store = handle.store
    return () => handle.release()
  })
  return {
    get current() {
      return store
    },
    retry() {
      attempt += 1
    },
  }
}

const base = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/console/sessions`
const OkSchema = v.object({ ok: v.literal(true) })

export const consoleApi = {
  list: (projectId: string, signal?: AbortSignal) => api.get(base(projectId), ConsoleSessionsSchema, signal),
  create: (projectId: string, text: string): Promise<ConsoleConversation> =>
    api.post(base(projectId), { text }, ConsoleConversationSchema),
  say: (projectId: string, sessionId: string, text: string) =>
    api.post(`${base(projectId)}/${encodeURIComponent(sessionId)}/messages`, { text }, OkSchema),
  stop: (projectId: string, sessionId: string) =>
    api.post(`${base(projectId)}/${encodeURIComponent(sessionId)}/stop`, undefined, OkSchema),
  confirm: (projectId: string, sessionId: string, messageId: string): Promise<Command> =>
    api.post(
      `${base(projectId)}/${encodeURIComponent(sessionId)}/proposals/${encodeURIComponent(messageId)}/confirm`,
      undefined,
      CommandSchema,
    ),
  dismiss: (projectId: string, sessionId: string, messageId: string) =>
    api.post(
      `${base(projectId)}/${encodeURIComponent(sessionId)}/proposals/${encodeURIComponent(messageId)}/dismiss`,
      undefined,
      OkSchema,
    ),
}
