/**
 * The socket side of the hub (ARCHITECTURE §10): one WebSocket per browser tab. Checks the client's protocol
 * version, greets it, and routes `sub`/`unsub` to the module that serves the topic kind. Revision buffers,
 * coalescing and back-pressure are added on top of this in the hub package (WP A3).
 */
import type { IncomingMessage } from 'node:http'
import {
  type Change,
  CLOSE_CODES,
  ClientMessageSchema,
  type ErrorCode,
  type Hello,
  PROTOCOL_PARAM,
  PROTOCOL_VERSION,
  parse,
  protocolMismatch,
  type ServerMessage,
  type Topic,
  type TopicKind,
  topicKey,
} from '@ratchet-ui/shared'
import type { WebSocket } from 'ws'
import type { AnyTopicProvider, Hub, TopicSink, TopicSubscription } from '../module.ts'

export interface SocketHubOptions {
  providers: readonly AnyTopicProvider[]
  /**
   * The registered projects. A subscription to a project's topic ends with a `gone` frame when the project is
   * removed, or replaced by another registration of the same id (ARCHITECTURE §10).
   */
  projects?: { get(id: string): object | null; subscribe(listener: () => void): () => void }
  user: string
  now(): Date
  log(level: 'info' | 'warn' | 'error', message: string): void
}

export interface SocketHub {
  hub: Hub
  /** Take over a freshly upgraded socket. */
  accept(socket: WebSocket, request: IncomingMessage): void
}

interface Subscription {
  key: string
  /** The project the topic belongs to and its registration when subscribed; null for `projects`. */
  project: { id: string; context: object | null } | null
  open: TopicSubscription | null
  closed: boolean
  /** The revision the client holds for this subscription: the last frame's, or the `since` it sent. */
  rev: number | null
}

/** A client whose queue stays above this for long is dropped (ARCHITECTURE §10: 4 MB). */
export const BACKLOG_LIMIT = 4 * 1024 * 1024

/** Read the client's declared protocol version from `/ws?protocol=N`; undefined when it declared none. */
function declaredProtocol(request: IncomingMessage): number | undefined {
  const value = new URL(request.url ?? '/', 'http://localhost').searchParams.get(PROTOCOL_PARAM)
  return value === null ? undefined : Number(value)
}

export function createSocketHub(options: SocketHubOptions): SocketHub {
  const providers = new Map<TopicKind, AnyTopicProvider>()
  for (const provider of options.providers) {
    if (providers.has(provider.kind)) throw new Error(`two modules serve the topic kind "${provider.kind}"`)
    providers.set(provider.kind, provider)
  }
  const counts = new Map<string, number>()
  const count = (key: string, by: number) => {
    const next = (counts.get(key) ?? 0) + by
    if (next <= 0) counts.delete(key)
    else counts.set(key, next)
  }

  function accept(socket: WebSocket, request: IncomingMessage): void {
    const send = (message: ServerMessage) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message))
    }

    const declared = declaredProtocol(request)
    if (declared !== undefined) {
      const mismatch = protocolMismatch(PROTOCOL_VERSION, declared)
      if (mismatch !== null) {
        send({ t: 'error', code: mismatch.code, message: mismatch.message })
        socket.close(CLOSE_CODES.protocolMismatch, 'protocol mismatch')
        return
      }
    }

    const hello: Hello = {
      t: 'hello',
      protocol: PROTOCOL_VERSION,
      serverTime: options.now().toISOString(),
      user: options.user,
    }
    send(hello)

    const subscriptions = new Map<number, Subscription>()

    const close = (id: number) => {
      const entry = subscriptions.get(id)
      if (entry === undefined) return
      subscriptions.delete(id)
      entry.closed = true
      count(entry.key, -1)
      entry.open?.close()
    }

    const sinkFor = (id: number, entry: Subscription): TopicSink => {
      const live = () => !entry.closed && subscriptions.get(id) === entry
      return {
        snapshot: (rev: number, data: unknown) => {
          if (!live()) return
          entry.rev = rev
          send({ t: 'snap', id, rev, data })
        },
        delta: (rev: number, changes: Change[]) => {
          if (!live()) return
          const from = entry.rev ?? rev - 1
          entry.rev = rev
          send({ t: 'delta', id, from, rev, changes })
        },
        events: (events: unknown[]) => live() && send({ t: 'event', id, events }),
        gone: (reason: string) => {
          if (!live()) return
          send({ t: 'gone', id, reason })
          close(id)
        },
        error: (code: ErrorCode, message: string) => live() && send({ t: 'error', id, code, message }),
        backlog: () => socket.bufferedAmount,
        tooSlow: () => dropSlowClient(),
      }
    }

    let dropping = false
    const dropSlowClient = () => {
      if (dropping) return
      dropping = true
      options.log('warn', 'a client could not keep up and was disconnected; it resumes with a snapshot')
      socket.close(CLOSE_CODES.tooSlow, 'too slow')
      setTimeout(() => socket.terminate(), 1000).unref()
    }

    const subscribe = async (id: number, topic: Topic, since: number | null) => {
      close(id)
      const provider = providers.get(topic.k)
      if (provider === undefined) {
        send({ t: 'error', id, code: 'unknown_topic', message: `no module serves topics of kind "${topic.k}"` })
        return
      }
      const project = 'p' in topic ? { id: topic.p, context: options.projects?.get(topic.p) ?? null } : null
      const entry: Subscription = { key: topicKey(topic), project, open: null, closed: false, rev: since }
      subscriptions.set(id, entry)
      count(entry.key, 1)
      try {
        const open = await provider.open(topic as never, { since }, sinkFor(id, entry))
        if (entry.closed) open.close()
        else entry.open = open
      } catch (error) {
        options.log('error', `topic ${entry.key} failed to open: ${error instanceof Error ? error.message : error}`)
        if (subscriptions.get(id) === entry) {
          send({ t: 'error', id, code: 'internal', message: 'the topic could not be opened' })
          close(id)
        }
      }
    }

    socket.on('message', (data) => {
      let payload: unknown
      try {
        payload = JSON.parse(String(data))
      } catch {
        send({ t: 'error', code: 'invalid', message: 'a message must be one JSON document' })
        return
      }
      const message = parse(ClientMessageSchema, payload)
      if (message === null) {
        send({ t: 'error', code: 'invalid', message: 'not a message of this protocol' })
        return
      }
      if (message.t === 'ping') send({ t: 'pong' })
      else if (message.t === 'unsub') close(message.id)
      else void subscribe(message.id, message.topic, message.since ?? null)
    })

    // A removed (or re-added) project ends every subscription to its topics.
    const unwatch = options.projects?.subscribe(() => {
      for (const [id, entry] of [...subscriptions]) {
        const project = entry.project
        if (project === null || project.context === null) continue
        if (options.projects?.get(project.id) === project.context) continue
        sinkFor(id, entry).gone(`project ${project.id} was removed from this server`)
      }
    })

    socket.on('close', () => {
      unwatch?.()
      for (const id of [...subscriptions.keys()]) close(id)
    })
  }

  return { hub: { subscribers: (key) => counts.get(key) ?? 0 }, accept }
}
