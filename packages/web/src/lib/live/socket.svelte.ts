/**
 * The one WebSocket of a browser tab (ARCHITECTURE §10): connects with the protocol version, checks the
 * server's hello, subscribes topics, routes frames to their listeners, and reconnects with backoff. After
 * a reconnect every topic is subscribed again with the revision it last saw (`since`), so the server sends
 * only what was missed. While disconnected `staleSince` says since when the data on screen is old (UX-5).
 */
import {
  acceptHello,
  type Change,
  CLOSE_CODES,
  type ClientMessage,
  PROTOCOL_PARAM,
  PROTOCOL_VERSION,
  parse,
  ServerMessageSchema,
  type Topic,
} from '@ratchet-ui/shared'
import { clock } from '../format/clock.svelte.ts'

export type LinkState = 'connecting' | 'live' | 'offline' | 'incompatible' | 'signed-out'

/** The part of `WebSocket` this client uses; tests pass a fake. */
export interface SocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'open' | 'close' | 'message' | 'error', listener: (event: Event) => void): void
}

export type SocketFactory = (url: string) => SocketLike

/** What a topic's owner receives. */
export interface TopicListener {
  onSnap(rev: number, data: unknown): void
  /** `from` is the revision the changes apply to (the server's `from`, else `rev - 1`). */
  onDelta(rev: number, changes: Change[], from: number): void
  onEvents?(events: unknown[]): void
  onGone?(reason: string): void
  onError?(code: string, message: string): void
  /** The revision to resume from, or null to ask for a fresh snapshot. */
  since(): number | null
}

export interface SocketOptions {
  url?: string
  factory?: SocketFactory
  /** First reconnect delay; doubles up to `maxDelayMs`. */
  baseDelayMs?: number
  maxDelayMs?: number
  /** A connection silent for this long is presumed dead and replaced. */
  silenceMs?: number
  /** Whether a login is required and this browser has one (`GET /api/me`); null when it cannot be asked. */
  whoAmI?: () => Promise<{ loginRequired: boolean; authenticated: boolean } | null>
}

async function askWhoAmI(): Promise<{ loginRequired: boolean; authenticated: boolean } | null> {
  const response = await fetch('/api/me', { credentials: 'same-origin' })
  return response.ok ? ((await response.json()) as { loginRequired: boolean; authenticated: boolean }) : null
}

const OPEN = 1

function defaultUrl(): string {
  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws'
  return `${scheme}://${window.location.host}/ws?${PROTOCOL_PARAM}=${PROTOCOL_VERSION}`
}

interface Subscription {
  topic: Topic
  listener: TopicListener
  /** Ask for a fresh snapshot on the next (re)subscribe instead of resuming. */
  fresh: boolean
}

export class LiveSocket {
  state = $state<LinkState>('connecting')
  /** The signed-in user's name from the server's hello. */
  user = $state<string | null>(null)
  /** Epoch ms since which the shown data may be out of date, while not live. */
  staleSince = $state<number | null>(null)
  /** A short reason for the last refusal (protocol mismatch). */
  problem = $state<string | null>(null)

  #options: Required<Omit<SocketOptions, 'url'>> & { url: string | null }
  #socket: SocketLike | null = null
  #subs = new Map<number, Subscription>()
  #nextId = 1
  #attempt = 0
  #retry: ReturnType<typeof setTimeout> | null = null
  #keepalive: ReturnType<typeof setInterval> | null = null
  #lastHeard = 0
  #helloed = false
  #stopped = true

  constructor(options: SocketOptions = {}) {
    this.#options = {
      url: options.url ?? null,
      factory: options.factory ?? ((url) => new WebSocket(url)),
      baseDelayMs: options.baseDelayMs ?? 500,
      maxDelayMs: options.maxDelayMs ?? 10_000,
      silenceMs: options.silenceMs ?? 45_000,
      // A test's fake socket has no server behind it to ask.
      whoAmI: options.whoAmI ?? (options.factory ? async () => null : askWhoAmI),
    }
  }

  /** Change where and how to connect; only while stopped (tests point the app's client at a fake). */
  configure(options: SocketOptions): void {
    if (!this.#stopped) throw new Error('configure() needs a stopped socket')
    if (options.url !== undefined) this.#options.url = options.url
    if (options.factory) {
      this.#options.factory = options.factory
      this.#options.whoAmI = async () => null
    }
    if (options.baseDelayMs !== undefined) this.#options.baseDelayMs = options.baseDelayMs
    if (options.maxDelayMs !== undefined) this.#options.maxDelayMs = options.maxDelayMs
    if (options.silenceMs !== undefined) this.#options.silenceMs = options.silenceMs
    if (options.whoAmI) this.#options.whoAmI = options.whoAmI
  }

  /** Subscriptions currently held, for tests and diagnostics. */
  get subscriptionCount(): number {
    return this.#subs.size
  }

  start(): void {
    if (!this.#stopped) return
    this.#stopped = false
    this.#connect()
    this.#keepalive = setInterval(() => this.#checkAlive(), Math.max(1000, this.#options.silenceMs / 3))
  }

  stop(): void {
    this.#stopped = true
    if (this.#retry) clearTimeout(this.#retry)
    if (this.#keepalive) clearInterval(this.#keepalive)
    this.#retry = null
    this.#keepalive = null
    const socket = this.#socket
    this.#socket = null
    socket?.close(1000, 'client stopped')
  }

  /** Subscribe a topic; returns the subscription id. */
  subscribe(topic: Topic, listener: TopicListener): number {
    const id = this.#nextId++
    this.#subs.set(id, { topic, listener, fresh: false })
    this.#sendSub(id)
    return id
  }

  unsubscribe(id: number): void {
    if (!this.#subs.delete(id)) return
    this.#send({ t: 'unsub', id })
  }

  /** Drop what the topic holds and ask for a fresh snapshot (after a gap or an unreadable frame). */
  resubscribe(id: number): void {
    const sub = this.#subs.get(id)
    if (!sub) return
    sub.fresh = true
    this.#send({ t: 'unsub', id })
    this.#sendSub(id)
  }

  #sendSub(id: number): void {
    const sub = this.#subs.get(id)
    if (!sub || !this.#helloed) return
    const since = sub.fresh ? null : sub.listener.since()
    sub.fresh = false
    this.#send(since === null ? { t: 'sub', id, topic: sub.topic } : { t: 'sub', id, topic: sub.topic, since })
  }

  #send(message: ClientMessage): void {
    if (this.#socket?.readyState === OPEN && this.#helloed) this.#socket.send(JSON.stringify(message))
  }

  #connect(): void {
    if (this.#stopped) return
    this.#helloed = false
    if (this.state !== 'offline') this.state = 'connecting'
    let socket: SocketLike
    try {
      socket = this.#options.factory(this.#options.url ?? defaultUrl())
    } catch {
      this.#scheduleReconnect()
      return
    }
    this.#socket = socket
    this.#lastHeard = Date.now()
    socket.addEventListener('message', (event) => {
      if (socket === this.#socket) this.#onMessage((event as MessageEvent).data)
    })
    socket.addEventListener('close', (event) => {
      if (socket === this.#socket) this.#onClose((event as CloseEvent).code)
    })
  }

  #onMessage(raw: unknown): void {
    this.#lastHeard = Date.now()
    let payload: unknown
    try {
      payload = JSON.parse(String(raw))
    } catch {
      return
    }
    if (!this.#helloed) {
      const hello = acceptHello(payload)
      if ('code' in hello) {
        this.problem = hello.message
        this.state = 'incompatible'
        this.#stopped = true
        this.#socket?.close(1000, 'protocol mismatch')
        return
      }
      this.#helloed = true
      this.#attempt = 0
      this.user = hello.user
      clock.syncTo(hello.serverTime)
      for (const id of this.#subs.keys()) this.#sendSub(id)
      this.state = 'live'
      this.staleSince = null
      return
    }
    const message = parse(ServerMessageSchema, payload)
    if (message === null) return
    switch (message.t) {
      case 'snap':
        this.#subs.get(message.id)?.listener.onSnap(message.rev, message.data)
        break
      case 'delta':
        this.#subs.get(message.id)?.listener.onDelta(message.rev, message.changes, message.from ?? message.rev - 1)
        break
      case 'event':
        this.#subs.get(message.id)?.listener.onEvents?.(message.events)
        break
      case 'gone': {
        const sub = this.#subs.get(message.id)
        this.#subs.delete(message.id)
        sub?.listener.onGone?.(message.reason)
        break
      }
      case 'error':
        if (message.id !== undefined) this.#subs.get(message.id)?.listener.onError?.(message.code, message.message)
        break
      default:
        break
    }
  }

  #onClose(code: number): void {
    const refusedBeforeHello = !this.#helloed
    this.#socket = null
    this.#helloed = false
    if (code === CLOSE_CODES.protocolMismatch) {
      this.state = 'incompatible'
      this.#stopped = true
      return
    }
    if (code === CLOSE_CODES.unauthorized) {
      this.#signedOut()
      return
    }
    if (this.#stopped) return
    // A server with a login refuses a socket without a session before it opens (HTTP 401), which a browser
    // reports only as a dropped connection: ask whether the session ended, rather than retry for ever.
    if (refusedBeforeHello) void this.#checkSignedIn()
    if (this.state === 'live') this.staleSince = Date.now()
    else if (this.staleSince === null) this.staleSince = Date.now()
    this.state = 'offline'
    if (code === CLOSE_CODES.tooSlow) {
      // Dropped for falling behind: start over from fresh snapshots, at once.
      for (const sub of this.#subs.values()) sub.fresh = true
      this.#attempt = 0
      this.#retry = setTimeout(() => this.#connect(), 0)
      return
    }
    this.#scheduleReconnect()
  }

  /** The session ended (an expired, revoked or signed-out login): retrying cannot help until the person signs in. */
  #signedOut(): void {
    if (this.#retry !== null) clearTimeout(this.#retry)
    this.#retry = null
    // A connection opened while the answer was on its way would be refused too.
    this.#socket?.close(1000, 'signed out')
    this.#socket = null
    if (this.staleSince === null) this.staleSince = Date.now()
    this.state = 'signed-out'
    this.#stopped = true
  }

  async #checkSignedIn(): Promise<void> {
    const me = await this.#options.whoAmI().catch(() => null)
    if (me === null || this.#stopped || this.state === 'live') return
    if (me.loginRequired && !me.authenticated) this.#signedOut()
  }

  #scheduleReconnect(): void {
    if (this.#stopped) return
    const base = Math.min(this.#options.maxDelayMs, this.#options.baseDelayMs * 2 ** this.#attempt++)
    const delay = Math.round(base * (0.8 + Math.random() * 0.4))
    this.#retry = setTimeout(() => this.#connect(), delay)
  }

  /** Ping a quiet connection; replace one that stayed silent too long (a laptop that slept). */
  #checkAlive(): void {
    const socket = this.#socket
    if (!socket || socket.readyState !== OPEN || !this.#helloed) return
    if (Date.now() - this.#lastHeard > this.#options.silenceMs) {
      this.#socket = null
      socket.close(4000, 'silent')
      this.#onClose(4000)
      return
    }
    this.#send({ t: 'ping' })
  }
}
