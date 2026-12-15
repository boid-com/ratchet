/**
 * The live client: one socket, and one store per topic shared by every view that wants it (WP B2.3). A
 * view acquires a topic and releases it when it goes; the first acquire subscribes, the last release
 * unsubscribes. Views read stores; nothing fetches on its own timer.
 */
import type { Change, Topic } from '@ratchet-ui/shared'
import { topicKey } from '@ratchet-ui/shared'
import { type CommandsClient, commands } from './commands.svelte.ts'
import { CommandsFeed } from './commands-feed.svelte.ts'
import { JournalStore } from './journal.svelte.ts'
import { ProjectStore } from './project.svelte.ts'
import { ProjectsStore } from './projects.svelte.ts'
import { LiveSocket, type SocketOptions, type TopicListener } from './socket.svelte.ts'

/** A store that can take a topic's frames. Feature stores implement it to use `LiveClient.topic`. */
export interface FrameTarget {
  rev: number
  applySnapshot(rev: number, data: unknown): boolean
  applyDelta(rev: number, changes: Change[], now?: number, from?: number): 'applied' | 'duplicate' | 'gap' | 'invalid'
  fail(message: string, code?: string | null): void
  end?(reason: string): void
  /** New items of an append-only topic (journal events, agent events of the `run` topic). */
  applyEvents?(events: unknown[]): void
}

interface Entry<T> {
  store: T
  subId: number
  holders: number
  /** A fresh snapshot was asked for; deltas still in flight from before are ignored until it comes. */
  awaitingSnapshot: boolean
}

export interface Handle<T> {
  readonly store: T
  release(): void
}

export class LiveClient {
  readonly socket: LiveSocket
  #topics = new Map<string, Entry<FrameTarget>>()

  readonly #commands: CommandsClient

  constructor(options: SocketOptions = {}, commandsClient: CommandsClient = commands) {
    this.socket = new LiveSocket(options)
    this.#commands = commandsClient
  }

  start(): void {
    this.socket.start()
  }

  stop(): void {
    this.socket.stop()
  }

  /** How many topics are subscribed now. */
  get topicCount(): number {
    return this.#topics.size
  }

  projects(): Handle<ProjectsStore> {
    return this.topic({ k: 'projects' }, () => new ProjectsStore())
  }

  project(id: string): Handle<ProjectStore> {
    return this.topic({ k: 'project', p: id }, () => new ProjectStore(id))
  }

  /** The project's journal: the latest page, then every new event. */
  journal(id: string): Handle<JournalStore> {
    return this.topic({ k: 'journal', p: id }, () => new JournalStore(id))
  }

  /** The project's command queue, delivered into the shared commands client. */
  commands(id: string): Handle<CommandsFeed> {
    return this.topic({ k: 'commands', p: id }, () => new CommandsFeed(this.#commands))
  }

  /**
   * Hold a topic with a store of the caller's own kind (a feature area's store, for example the review
   * topic's). Views sharing a topic share its store; `create` runs for the first holder only.
   */
  topic<T extends FrameTarget>(topic: Topic, create: () => T): Handle<T> {
    const key = topicKey(topic)
    let entry = this.#topics.get(key) as Entry<T> | undefined
    if (!entry) {
      const store = create()
      const fresh: Entry<T> = { store, subId: -1, holders: 0, awaitingSnapshot: true }
      fresh.subId = this.socket.subscribe(topic, this.#listener(fresh))
      this.#topics.set(key, fresh as Entry<FrameTarget>)
      entry = fresh
    }
    entry.holders++
    const held = entry
    let released = false
    return {
      store: held.store,
      release: () => {
        if (released) return
        released = true
        held.holders--
        if (held.holders === 0) {
          this.socket.unsubscribe(held.subId)
          this.#topics.delete(key)
        }
      },
    }
  }

  #listener<T extends FrameTarget>(entry: Entry<T>): TopicListener {
    return {
      since: () => (entry.awaitingSnapshot || entry.store.rev < 0 ? null : entry.store.rev),
      onSnap: (rev, data) => {
        entry.awaitingSnapshot = false
        entry.store.applySnapshot(rev, data)
      },
      onDelta: (rev, changes, from) => {
        if (entry.awaitingSnapshot) return
        const result = entry.store.applyDelta(rev, changes, Date.now(), from)
        if (result === 'gap' || result === 'invalid') {
          entry.awaitingSnapshot = true
          this.socket.resubscribe(entry.subId)
        }
      },
      onEvents: (events) => {
        if (!entry.awaitingSnapshot) entry.store.applyEvents?.(events)
      },
      onGone: (reason) => entry.store.end?.(reason),
      onError: (code, message) => entry.store.fail(message, code),
    }
  }
}

/** The application's live client. */
export const live = new LiveClient()
