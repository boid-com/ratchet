/**
 * Feeds the `commands` topic of a project into lane D's commands client (`commands.svelte.ts`), so every
 * `CommandButton` and the Now page's queue follow commands from the socket instead of asking the server.
 * Snapshot `{ commands: Command[] }`; deltas name entity `command`.
 */
import { type Change, CommandSchema, parse } from '@ratchet-ui/shared'
import * as v from 'valibot'
import type { CommandsClient } from './commands.svelte.ts'
import type { DeltaResult, TopicStatus } from './project.svelte.ts'

const SnapshotSchema = v.object({ commands: v.array(CommandSchema) })

export class CommandsFeed {
  status = $state<TopicStatus>('loading')
  problem = $state<string | null>(null)
  /** The server's error code when it refused the topic (`not_found`, `unknown_topic`, …). */
  problemCode = $state<string | null>(null)
  rev = -1
  readonly #client: CommandsClient

  constructor(client: CommandsClient) {
    this.#client = client
  }

  applySnapshot(rev: number, data: unknown): boolean {
    const snapshot = parse(SnapshotSchema, data)
    if (snapshot === null) {
      this.fail('The server sent a command list this page cannot read.')
      return false
    }
    for (const command of snapshot.commands) this.#client.receive(command)
    this.#client.attachFeed()
    this.rev = rev
    this.status = 'ready'
    return true
  }

  applyDelta(rev: number, changes: Change[], _now = Date.now(), from = rev - 1): DeltaResult {
    if (this.rev < 0) return 'gap'
    if (rev <= this.rev) return 'duplicate'
    // The server coalesces revisions: a delta applies to the revision it names as `from`.
    if (from !== this.rev) return 'gap'
    const commands = []
    for (const change of changes) {
      if (change.entity !== 'command' || change.op !== 'upsert') continue
      const command = parse(CommandSchema, change.value)
      if (command === null) return 'invalid'
      commands.push(command)
    }
    for (const command of commands) this.#client.receive(command)
    this.rev = rev
    return 'applied'
  }

  fail(message: string, code: string | null = null): void {
    this.status = 'error'
    this.problem = message
    this.problemCode = code
  }
}
