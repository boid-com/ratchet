/** A WebSocket stand-in for the live client's tests: records what the client sends, delivers frames. */
import type { SocketFactory, SocketLike } from '../../src/lib/live/socket.svelte.ts'

type Listener = (event: Event) => void

export class FakeSocket implements SocketLike {
  readyState = 1
  readonly sent: Record<string, unknown>[] = []
  readonly url: string
  closedWith: number | null = null
  #listeners = new Map<string, Listener[]>()

  constructor(url: string) {
    this.url = url
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data))
  }

  close(code = 1000): void {
    this.closedWith = code
    this.readyState = 3
  }

  addEventListener(type: string, listener: Listener): void {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener])
  }

  /** The server sends a frame. */
  deliver(message: unknown): void {
    const event = new MessageEvent('message', { data: JSON.stringify(message) })
    for (const listener of this.#listeners.get('message') ?? []) listener(event)
  }

  hello(protocol = 1, user = 'owner'): void {
    this.deliver({ t: 'hello', protocol, serverTime: new Date().toISOString(), user })
  }

  /** The server or the network closes the connection. */
  drop(code = 1006): void {
    this.readyState = 3
    const event = new CloseEvent('close', { code })
    for (const listener of this.#listeners.get('close') ?? []) listener(event)
  }

  /** What the client sent since the last call, by type. */
  take(): Record<string, unknown>[] {
    return this.sent.splice(0)
  }
}

export function fakeServer(): { factory: SocketFactory; sockets: FakeSocket[]; last(): FakeSocket } {
  const sockets: FakeSocket[] = []
  return {
    sockets,
    factory: (url) => {
      const socket = new FakeSocket(url)
      sockets.push(socket)
      return socket
    },
    last: () => {
      const socket = sockets[sockets.length - 1]
      if (!socket) throw new Error('no socket was opened')
      return socket
    },
  }
}
