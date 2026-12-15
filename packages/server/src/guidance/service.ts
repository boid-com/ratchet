/**
 * Guidance (ARCHITECTURE §14, PRODUCT GDN-1…5): a message to a task, the planner or the manager is checked,
 * sent as a catalogue action through the command queue, and followed through its life.
 *
 * - To a task: `task.tell` (CORE-3). Ratchet stores it in the task record and answers with its id (G<n>)
 *   and whether a running worker reads it at its next step (`live`). The journal then says what became of
 *   it: `guidance.delivered` (a worker read it, at a time, in try n), `guidance.briefed` (it is in the brief
 *   of try n) or `guidance.cleared` (withdrawn, or the task was accepted first).
 * - To the planner: `plan.guidance`; to the manager: `manager.now` with the text as its note (CORE-4). Both
 *   run the role now; the message is `sent` and names the plan or review it ran with.
 *
 * The task record is the truth (ruling 27): nothing here re-sends or carries a message. The rows keep what
 * Ratchet does not: the author, the feedback item, the check's result and the command that carried it.
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  ActionName,
  Command,
  Guidance,
  GuidanceState,
  GuidanceTarget,
  IssueGuidanceRequest,
  JournalEvent,
} from '@ratchet-ui/shared'
import { CommandsError, type CommandsService } from '../commands/service.ts'
import type { ProjectContext } from '../module.ts'
import { lintFacts, liveReceipt, runningPreset } from './facts.ts'
import { lintGuidance } from './lint.ts'
import { type GuidanceChange, GuidanceStore } from './store.ts'

export interface GuidanceServiceOptions {
  readonly db: DatabaseSync
  readonly commands: CommandsService
  readonly project: (id: string) => ProjectContext | null
  readonly now?: () => Date
  readonly newId?: () => string
}

/** Runner presets whose running worker reads a message at its next step (CORE-3), with their capability. */
const LIVE_PRESETS: Readonly<Record<string, 'tell.live.dsh' | 'tell.live.claude'>> = {
  dsh: 'tell.live.dsh',
  claude: 'tell.live.claude',
}
/** Journal events that move a message on, once Ratchet has stored it. */
const LIFE_EVENTS = ['task.told', 'guidance.briefed', 'guidance.delivered', 'guidance.cleared'] as const
/** How often the receipts of messages waiting for a running worker are looked for. */
const RECEIPT_POLL_MS = 2000

/** How many of a type's journal events the live index is asked for when a message is reconciled. */
const RECONCILE_LIMIT = 100_000

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)
const number = (value: unknown): number | null => (typeof value === 'number' ? value : null)

/** The catalogue action and parameters that carry a message to its target. */
function actionFor(target: GuidanceTarget, message: string): { action: ActionName; params: Record<string, unknown> } {
  if (target.kind === 'task') return { action: 'task.tell', params: { taskId: target.taskId, text: message } }
  if (target.kind === 'planner') return { action: 'plan.guidance', params: { text: message } }
  return { action: 'manager.now', params: { note: message } }
}

export class GuidanceService {
  readonly #store: GuidanceStore
  readonly #options: GuidanceServiceOptions
  readonly #now: () => Date
  readonly #newId: () => string
  readonly #unsubscribe = new Map<string, () => void>()
  #stopCommands: (() => void) | null = null
  /** While a message waits for a running worker: look for the runner's receipt (see `liveReceipt`). */
  #receiptTimer: NodeJS.Timeout | null = null
  #checkingReceipts = false

  constructor(options: GuidanceServiceOptions) {
    this.#options = options
    this.#store = new GuidanceStore(options.db)
    this.#now = options.now ?? (() => new Date())
    this.#newId = options.newId ?? randomUUID
  }

  /**
   * What sending would do, without storing or sending anything: the check's result (`refused` when it
   * refuses) and, for a task, whether a worker running it now would read the message at its next step.
   */
  async check(projectId: string, request: IssueGuidanceRequest, author: string): Promise<Guidance> {
    const context = this.#context(projectId)
    const lint = lintGuidance(request.text, await lintFacts(context, request.target))
    return {
      ...this.#draft(projectId, request, author, lint),
      id: '',
      state: lint.refused.length > 0 ? 'refused' : 'queued',
      live: request.target.kind === 'task' ? await this.#liveNow(context, request.target.taskId) : null,
    }
  }

  /** Check and send a message. Refused text is not stored: the answer is `invalid` with the check's result. */
  async send(projectId: string, request: IssueGuidanceRequest, author: string): Promise<Guidance> {
    const context = this.#context(projectId)
    const lint = lintGuidance(request.text, await lintFacts(context, request.target))
    if (lint.refused.length > 0) throw new CommandsError('invalid', lint.refused.join(' '), { lint })
    const { action, params } = actionFor(request.target, request.text.trim())
    const command = await this.#options.commands.issue(projectId, { action, params }, { actor: author })
    const row = this.#store.insert({ ...this.#draft(projectId, request, author, lint), commandId: command.id })
    // The command may have moved on while the row was written: take its state now.
    return this.#fromCommand(this.#options.commands.get(projectId, command.id)) ?? row
  }

  /** A project's messages, oldest first: all, or those to one target. */
  list(projectId: string, target?: GuidanceTarget): Guidance[] {
    this.#context(projectId)
    return this.#store.list(projectId, target)
  }

  /** Follow commands and journals; settle what happened while the server was down. */
  start(projects: readonly ProjectContext[]): void {
    this.#stopCommands ??= this.#options.commands.onChange((command) => this.#fromCommand(command))
    this.#receiptTimer ??= setInterval(() => void this.#checkReceipts(), RECEIPT_POLL_MS)
    this.#receiptTimer.unref()
    this.follow(projects)
    for (const row of this.#store.open()) {
      const command = row.commandId === null ? null : this.#safeCommand(row.projectId, row.commandId)
      const current = command === null ? row : (this.#fromCommand(command) ?? row)
      this.#reconcile(current)
    }
  }

  /** Follow the journals of these projects (call again when projects are added). */
  follow(projects: readonly ProjectContext[]): void {
    for (const context of projects) {
      const id = context.project.id
      if (this.#unsubscribe.has(id)) continue
      this.#unsubscribe.set(
        id,
        context.index.subscribeEvents((events) => {
          for (const event of events) this.#fromEvent(id, event)
        }),
      )
    }
  }

  stop(): void {
    this.#stopCommands?.()
    this.#stopCommands = null
    if (this.#receiptTimer !== null) clearInterval(this.#receiptTimer)
    this.#receiptTimer = null
    for (const unsubscribe of this.#unsubscribe.values()) unsubscribe()
    this.#unsubscribe.clear()
  }

  // ---- internals -----------------------------------------------------------------------------

  /**
   * A message sent to a running worker is read at its next step, but Ratchet journals that only when it collects
   * the run, which on a long try is up to an hour later. The runner's receipt says it at once: mark the message
   * read with that try and time (Ratchet's later `guidance.delivered` carries the same and finds it moved on).
   * Only pending live messages are looked at, so with none this does nothing.
   */
  async #checkReceipts(): Promise<void> {
    if (this.#checkingReceipts) return
    this.#checkingReceipts = true
    try {
      for (const row of this.#store.open()) {
        if (row.state !== 'pending' || row.live !== true || row.ratchetId === null || row.target.kind !== 'task')
          continue
        const context = this.#options.project(row.projectId)
        if (context === null) continue
        const receipt = await liveReceipt(context, row.target.taskId, row.ratchetId).catch(() => null)
        if (receipt === null) continue
        const current = this.#store.get(row.id)
        if (current?.state !== 'pending') continue
        this.#store.update(row.id, { state: 'delivered', attempt: receipt.attempt, deliveredAt: receipt.deliveredAt })
      }
    } finally {
      this.#checkingReceipts = false
    }
  }

  #context(projectId: string): ProjectContext {
    const context = this.#options.project(projectId)
    if (context === null) throw new CommandsError('not_found', `no project ${projectId}`)
    return context
  }

  #draft(projectId: string, request: IssueGuidanceRequest, author: string, lint: Guidance['lint']): Guidance {
    return {
      id: this.#newId(),
      projectId,
      target: request.target,
      text: request.text.trim(),
      author,
      createdAt: this.#now().toISOString(),
      state: 'queued',
      commandId: null,
      ratchetId: null,
      live: null,
      attempt: null,
      deliveredAt: null,
      feedbackId: request.feedbackId ?? null,
      lint,
      roleRun: null,
      note: null,
    }
  }

  /** Whether a worker running the task now would read a message at its next step. */
  async #liveNow(context: ProjectContext, taskId: string): Promise<boolean> {
    const preset = await runningPreset(context, taskId)
    const capability = preset === null ? undefined : LIVE_PRESETS[preset]
    return capability !== undefined && (await this.#options.commands.can(context.project.id, capability))
  }

  #safeCommand(projectId: string, commandId: string): Command | null {
    try {
      return this.#options.commands.get(projectId, commandId)
    } catch {
      return null
    }
  }

  /** Move a message on from its command's state. Returns the row when the command carried one. */
  #fromCommand(command: Command): Guidance | null {
    const row = this.#store.byCommand(command.id)
    if (row === null || row.state !== 'queued') return row
    if (command.state === 'failed' || command.state === 'cancelled') {
      const result = command.result
      return this.#store.update(row.id, {
        state: 'refused',
        note:
          command.state === 'cancelled' ? 'cancelled before it was sent' : (result?.message ?? result?.code ?? null),
      })
    }
    if (command.state !== 'done') return row
    const document = record(command.result?.document)
    if (row.target.kind !== 'task') {
      const run = number(document.n)
      return this.#store.update(row.id, { state: 'sent', roleRun: run })
    }
    const ratchetId = text(document.guidanceId)
    if (ratchetId === null) return row
    const told = this.#store.update(row.id, { state: 'pending', ratchetId, live: document.live === true })
    return this.#reconcile(told)
  }

  /** Apply what the project's journal already says about a stored message (it may have moved on first). */
  #reconcile(row: Guidance): Guidance {
    if (row.state !== 'pending' && row.state !== 'queued') return row
    const index = this.#options.project(row.projectId)?.index
    if (index === undefined) return row
    let current = row
    for (const type of LIFE_EVENTS) {
      for (const event of index.events(0, RECONCILE_LIMIT, type).events) {
        current = this.#fromEvent(row.projectId, event, current) ?? current
      }
    }
    return current
  }

  /**
   * Move a message on from one journal event. With `only`, the event is applied to that row alone (and the
   * updated row returned); otherwise to whichever row it concerns.
   */
  #fromEvent(projectId: string, event: JournalEvent, only?: Guidance): Guidance | null {
    const taskId = text(event.taskId)
    const find = (ratchetId: string) =>
      only !== undefined
        ? only.ratchetId === ratchetId && only.target.kind === 'task' && only.target.taskId === taskId
          ? only
          : null
        : taskId === null
          ? null
          : this.#store.byRatchetId(projectId, taskId, ratchetId)
    const move = (ratchetId: string | null, from: readonly GuidanceState[], change: GuidanceChange) => {
      const row = ratchetId === null ? null : find(ratchetId)
      return row !== null && from.includes(row.state) ? this.#store.update(row.id, change) : null
    }
    const attempt = number(event.attempt)
    switch (event.type) {
      case 'task.told': {
        // A command that ended while this server was down: its request id names it (CORE-1).
        const request = text(event.request)
        const row = only ?? (request === null ? null : this.#store.byCommand(request))
        if (row === null || row.commandId !== request || row.state !== 'queued') return null
        return this.#store.update(row.id, {
          state: 'pending',
          ratchetId: text(event.guidanceId),
          live: event.live === true,
        })
      }
      case 'guidance.delivered':
        return move(text(event.guidanceId), ['queued', 'pending', 'cleared'], {
          state: 'delivered',
          attempt,
          deliveredAt: text(event.at) ?? event.ts,
        })
      case 'guidance.briefed': {
        const ids = Array.isArray(event.guidanceIds) ? event.guidanceIds.map(text) : []
        let last: Guidance | null = null
        for (const id of ids) last = move(id, ['queued', 'pending'], { state: 'briefed', attempt }) ?? last
        return last
      }
      case 'guidance.cleared': {
        const ids = Array.isArray(event.guidanceIds) ? event.guidanceIds.map(text) : []
        const note = text(event.reason)
        let last: Guidance | null = null
        for (const id of ids) last = move(id, ['queued', 'pending'], { state: 'cleared', note }) ?? last
        return last
      }
      default:
        return null
    }
  }
}
