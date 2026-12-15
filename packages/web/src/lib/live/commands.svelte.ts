/**
 * Issuing actions and following them (ARCHITECTURE §12 "Commands"; PRODUCT NOW-7, ACT-3). Owned by lane D
 * (ruling 29); every view uses it through `CommandButton` or `commands.pendingFor(…)`.
 *
 * A command shows as pending in place the moment it is issued, and the view never assumes success: the
 * state comes from the server. The live store feeds the `commands` topic in through `receive()` and calls
 * `attachFeed()`; until a feed is attached, a command issued here is followed by asking the server once a
 * second while it is pending, so a button still reaches its final state.
 */
import {
  type ActionName,
  type Command,
  type CommandTarget,
  type ErrorCode,
  PENDING_COMMAND_STATES,
} from '@ratchet-ui/shared'
import { toasts } from '../ui/toast.svelte.ts'

/** A refusal from the server (`{ error: { code, message, details? } }`). */
export class CommandRequestError extends Error {
  readonly code: ErrorCode | 'network'
  readonly status: number
  readonly details: unknown
  constructor(code: ErrorCode | 'network', status: number, message: string, details: unknown = undefined) {
    super(message)
    this.code = code
    this.status = status
    this.details = details
  }
}

const isPending = (command: Command) => PENDING_COMMAND_STATES.includes(command.state)

export class CommandsClient {
  #byId = $state<Record<string, Command>>({})
  #feed = false
  readonly #fetch: typeof fetch
  readonly #pollMs: number

  constructor(options: { fetch?: typeof fetch; pollMs?: number } = {}) {
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init))
    this.#pollMs = options.pollMs ?? 1000
  }

  get(id: string): Command | undefined {
    return this.#byId[id]
  }

  /** Every known command of a project that is still to run or running, oldest first. */
  pending(projectId: string): Command[] {
    return Object.values(this.#byId)
      .filter((command) => command.projectId === projectId && isPending(command))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  /** Every known command of a project, newest first (the Activity page's command log; lane B). */
  list(projectId: string): Command[] {
    return Object.values(this.#byId)
      .filter((command) => command.projectId === projectId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  /** Pending commands that concern one task, question, … (shown in place on its card or row). */
  pendingFor(projectId: string, target: CommandTarget): Command[] {
    return this.pending(projectId).filter((command) =>
      command.targets.some((t) => t.kind === target.kind && t.id === target.id),
    )
  }

  /** A command as the server reported it (topic snapshot or delta, or a REST answer). */
  receive(command: Command): void {
    const known = this.#byId[command.id]
    // A late REST answer must not take a finished command back to pending.
    if (known !== undefined && !isPending(known) && isPending(command)) return
    this.#byId[command.id] = command
  }

  /** The live store delivers the `commands` topic from now on: stop asking the server. */
  attachFeed(): void {
    this.#feed = true
  }

  async issue(
    projectId: string,
    action: ActionName,
    params: Record<string, unknown>,
    seen?: Record<string, string | number>,
  ): Promise<Command> {
    const command = await this.#request<Command>(`/api/projects/${encodeURIComponent(projectId)}/commands`, 'POST', {
      action,
      params,
      ...(seen === undefined ? {} : { seen }),
    })
    this.receive(command)
    this.#follow(projectId, command.id)
    return command
  }

  async cancel(projectId: string, id: string): Promise<Command> {
    const command = await this.#request<Command>(this.#path(projectId, id), 'DELETE')
    this.receive(command)
    return command
  }

  async edit(projectId: string, id: string, params: Record<string, unknown>): Promise<Command> {
    const command = await this.#request<Command>(this.#path(projectId, id), 'PATCH', { params })
    this.receive(command)
    return command
  }

  #path(projectId: string, id: string): string {
    return `/api/projects/${encodeURIComponent(projectId)}/commands/${encodeURIComponent(id)}`
  }

  async #request<T>(path: string, method: string, body?: unknown): Promise<T> {
    let response: Response
    try {
      response = await this.#fetch(path, {
        method,
        headers: { 'x-ratchet-ui': '1', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    } catch (error) {
      throw new CommandRequestError('network', 0, `the server cannot be reached (${String(error)})`)
    }
    const payload = (await response.json().catch(() => null)) as
      | (T & { error?: undefined })
      | { error: { code: ErrorCode; message: string; details?: unknown } }
      | null
    if (!response.ok || payload === null || payload.error !== undefined) {
      const error = payload?.error
      throw new CommandRequestError(
        error?.code ?? 'internal',
        response.status,
        error?.message ?? response.statusText,
        error?.details,
      )
    }
    return payload as T
  }

  /** Without a socket feed, ask the server about a pending command until it has finished. */
  #follow(projectId: string, id: string): void {
    const tick = async () => {
      const known = this.#byId[id]
      if (this.#feed || known === undefined || !isPending(known)) return
      try {
        this.receive(await this.#request<Command>(this.#path(projectId, id), 'GET'))
      } catch {
        // Try again at the next tick; the server may be restarting.
      }
      setTimeout(tick, this.#pollMs)
    }
    setTimeout(tick, this.#pollMs)
  }
}

/** The one client the views share. */
export const commands = new CommandsClient()

/** How a command's state reads, and its tone (UX §3 state colours). */
export function commandStatus(command: Command): {
  tone: 'ok' | 'run' | 'wait' | 'warn' | 'bad' | 'mute'
  text: string
} {
  const message = command.result?.message ?? ''
  const inLine = command.position !== null && command.position > 1 ? ` (${command.position} in line)` : ''
  switch (command.state) {
    case 'queued':
      return command.waitingFor?.kind === 'command'
        ? { tone: 'wait', text: 'Waiting for an earlier command on the same item' }
        : { tone: 'wait', text: `Queued${inLine}` }
    case 'waiting-lock':
      // Ratchet's own inbox holds it (FL-1): the running cycle applies it at its next step, not at its end.
      if (command.waitingFor?.kind === 'inbox') {
        return command.waitingFor.deferred
          ? { tone: 'wait', text: 'Queued in Ratchet: it is applied when the try of its task ends' }
          : { tone: 'wait', text: 'Queued in Ratchet: the running cycle applies it at its next step' }
      }
      return { tone: 'wait', text: `Waiting for the supervisor to finish its current cycle${inLine}` }
    case 'running':
      return { tone: 'run', text: 'Running…' }
    case 'cancelled':
      return { tone: 'mute', text: 'Cancelled' }
    case 'done':
      return command.result?.outcome === 'no'
        ? { tone: 'warn', text: `Ran; the answer is no${message ? `: ${message}` : ''}` }
        : { tone: 'ok', text: 'Done' }
    case 'failed':
      switch (command.result?.outcome) {
        case 'stale':
          return { tone: 'warn', text: 'Not run: this changed after you looked. Look again.' }
        case 'stopped':
          return { tone: 'bad', text: `Not run: the supervisor is stopped or paused${message ? ` (${message})` : ''}` }
        case 'blocked':
          return { tone: 'mute', text: `Not available: ${message}` }
        case 'refused':
          return { tone: 'bad', text: `Refused: ${message}` }
        default:
          return { tone: 'bad', text: `Failed: ${message || 'no reason given'}` }
      }
  }
}

/** Both command lists offer cancellation. Keep the race with a command starting visible to the operator. */
export async function cancelCommand(projectId: string, id: string): Promise<void> {
  try {
    await commands.cancel(projectId, id)
  } catch (error) {
    toasts.show(`It could not be cancelled: ${error instanceof Error ? error.message : String(error)}`, { tone: 'bad' })
  }
}
