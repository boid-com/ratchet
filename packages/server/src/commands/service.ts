/**
 * The durable command queue (ARCHITECTURE §7.1; PRODUCT ACT-3, NOW-3, NOW-7; rulings 23 and 24).
 *
 * - A command is stored before anything runs.
 * - Per project there are two lanes. Lock-taking commands run one at a time, in order. Commands that take
 *   no lock run at once, one at a time, except that one concerning a task or question with an earlier
 *   lock-taking command still pending is held behind it (ruling 23).
 * - A lock-taking command is started with a bounded `--wait`. Ratchet says on stderr the moment it finds
 *   the lock busy (the command is then `waiting-lock`); if the wait runs out the process exits and the
 *   queue starts it again. No command depends on a sleeping process surviving.
 * - Before each start the targets are compared with the revisions the user saw; a changed target makes
 *   the command `failed` with outcome `stale` (NOW-3).
 * - A command can be cancelled or edited while it waits, never once it runs (ruling 23). A Ratchet with
 *   CORE-8 (`lock.calloff`) is started with `--announce-lock`: it says on stderr when it takes the lock (only
 *   then is the command `running`), and SIGUSR2 before that makes it give up having changed nothing, after
 *   it is ignored, so the decision is the child's and there is no race. Without CORE-8 no waiting child is
 *   signalled: a cancel or an edit takes effect when its (shorter) bounded wait ends, and is refused if it
 *   took the lock instead. SIGTERM is never used to stop a command.
 * - With Ratchet's own inbox (FL-1, `commands.inbox`) a lock-taking command that finds a cycle says "queued as
 *   request <id>" and is then in Ratchet's hands: the cycle applies it, its exit is the outcome. It is cancelled
 *   by `ratchet command withdraw`, never by calling its wait off (that would withdraw it), and not edited; a
 *   server stop leaves it there, one still held when its wait runs out (exit 6) is waited for again with the same
 *   id, and after a restart `ratchet command show` settles it; one cut short while applied may be partly applied.
 * - After a restart, an orphaned Ratchet child (recognised by its `RATCHET_UI_COMMAND` tag) that still waits
 *   is called off and one that runs is waited for; then the journal says whether the command made its
 *   change. A command whose outcome cannot be known is reported as such, never repeated.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  ACTION_NAMES,
  type ActionName,
  type ActionSpec,
  type CapabilityName,
  type Command,
  type CommandResult,
  ERROR_STATUS,
  type ErrorCode,
  type IssueCommandRequest,
  parseActionParams,
  type UnavailableReason,
} from '@ratchet-ui/shared'
import {
  ANNOUNCE_LOCK,
  buildArgv,
  callOffWait,
  classifyExit,
  queuedRequest,
  type RatchetCli,
  type RatchetProject,
  tookLock,
  waitingHolder,
  waitingRequest,
} from '../ratchet/cli.ts'
import { otherSpellings } from '../ratchet/spellings.ts'
import { redactJournalEvent, redactRecord } from '../redact.ts'
import { type ActionDef, actionDef } from './catalogue.ts'
import { type Lane, nextCommand, staleTarget } from './ordering.ts'
import { cliProbe, type InboxRequest, type StateProbe } from './probe.ts'
import { delay, RECOVERY_WAIT_MS, settleOrphan } from './process.ts'
import { isSandbox } from './sandbox.ts'
import { type CommandRow, CommandStore, toCommand } from './store.ts'

export interface CommandsServiceOptions {
  readonly db: DatabaseSync
  /** The project a command is for, or null when this server does not know it. */
  readonly projects: (projectId: string) => RatchetProject | null
  /**
   * The project's one Ratchet (ruling 41): the release that runs its cycles, which every command runs with and whose
   * capabilities gate every action.
   */
  readonly cli: (project: RatchetProject) => RatchetCli
  readonly probe?: StateProbe
  /** The server's data directory; files for `--file` options are written under `commands/` there. */
  readonly dataDir: string
  readonly now?: () => Date
  readonly newId?: () => string
  /** `--wait` of each start of a lock-taking command (default 60 s; at most 10 s for a Ratchet without CORE-8). */
  readonly lockWaitSeconds?: number
  /** Pause between two starts of a command that found the lock busy (default 250 ms). */
  readonly retryDelayMs?: number
  /**
   * Whether a project's schedule may be started or stopped (SET-4). Default: not for a sandbox, whose cycles are
   * run by its test or demo, never by a timer (CLAUDE.md rule 3).
   */
  readonly scheduleAllowed?: (project: RatchetProject) => boolean
}

/** The actions that install or remove Ratchet's timer. */
const SCHEDULE_ACTIONS: readonly ActionName[] = ['schedule.start', 'schedule.stop']

/** A refusal of a request: a protocol error code (its HTTP status follows, ARCHITECTURE §11) and details. */
export class CommandsError extends Error {
  readonly code: ErrorCode
  readonly status: number
  readonly details: unknown
  constructor(code: ErrorCode, message: string, details: unknown = undefined) {
    super(message)
    this.code = code
    this.status = ERROR_STATUS[code]
    this.details = details
  }
}

/** Why a lane's child is being stopped. `done` is called once the lane has acted on it (or could not). */
type Intent = (
  | { kind: 'cancel' }
  | { kind: 'edit'; row: Pick<CommandRow, 'params' | 'shown' | 'targets'> }
  | { kind: 'stop' }
) & { done: () => void }

/** The Ratchet process running for a command. */
interface Child {
  pid: number | null
  /** Started with `--announce-lock` (CORE-8): it says when it takes the lock, and SIGUSR2 calls its wait off. */
  announces: boolean
  /** It said it took the lock: from now on it runs to its end. */
  holding: boolean
  /**
   * It said Ratchet queued it in its inbox (FL-1): the cycle applies it, its exit is the outcome, and SIGUSR2
   * would withdraw it. Only a cancel withdraws it (`command withdraw`); nothing else signals this child.
   */
  inRatchet: boolean
}

/** A command whose lane is working on it now. */
interface Active {
  /** Aborted to keep the lane from starting another process for the command (never signals a child). */
  controller: AbortController
  child: Child | null
  intent: Intent | null
}

const FINAL = new Set(['done', 'failed', 'cancelled'])
/** How a command ends whose application Ratchet cut short (FL-1 `interrupted`): never "nothing was changed". */
const PARTLY_APPLIED =
  "Ratchet's application of it was cut short: it may be partly applied; check the item before you repeat it"
/** How a command in Ratchet's inbox ends whose child ended 5 and whose record Ratchet could not give (FL-1). */
const UNREADABLE_RECORD = "Ratchet's record of it could not be read: check the item before you repeat it"
/** How a command withdrawn from Ratchet's inbox ends (FL-1). */
const WITHDRAWN = "withdrawn from Ratchet's inbox before the cycle applied it; nothing was changed"

/** `--wait` cap without CORE-8, where a cancel or an edit waits for the child's wait to end. */
const BASELINE_WAIT_SECONDS = 10
/** The refusal of a cancel or an edit that came too late: the command took the lock, or ended, first. */
function lateConflict(row: CommandRow, what: 'cancelled' | 'edited'): CommandsError {
  return FINAL.has(row.state)
    ? new CommandsError('conflict', `the command ended before it could be ${what}`, { reason: 'finished' })
    : new CommandsError('conflict', `the command took the lock before it could be ${what}`, { reason: 'started' })
}

/** Why an action needing `capability` cannot run with the project's Ratchet, or null when it can. */
function missing(capability: CapabilityName | null, capabilities: ReadonlySet<string>): UnavailableReason | null {
  return capability === null || capabilities.has(capability) ? null : 'missing-capability'
}

/** The capability a command with these parameters needs: its own, or the one its parameters need (RS-3). */
function neededBy(def: ActionDef<ActionName>, params: Record<string, unknown>): CapabilityName | null {
  return def.needs?.(params as never) ?? def.capability
}

/** A result the queue writes itself, when no Ratchet process ran or its output is not the answer. */
function ownResult(outcome: CommandResult['outcome'], code: string, message: string): CommandResult {
  return { outcome, exitCode: null, code, message, document: null, stderrTail: '', ms: null }
}

/** Why a schedule action is refused for a sandbox, where it is issued and where it would run. */
const SANDBOX_NO_TIMER =
  'This is a sandbox project: its cycles are run by its test or demo, never by a timer (CLAUDE.md rule 3).'

export class CommandsService {
  readonly #store: CommandStore
  readonly #options: CommandsServiceOptions
  readonly #probe: StateProbe
  readonly #now: () => Date
  readonly #newId: () => string
  readonly #lanes = new Map<string, Partial<Record<Lane, Promise<void>>>>()
  readonly #active = new Map<string, Active>()
  readonly #listeners = new Set<(command: Command) => void>()
  #stopping = false

  #scheduleAllowed(project: RatchetProject): boolean {
    return (this.#options.scheduleAllowed ?? ((p: RatchetProject) => !isSandbox(p)))(project)
  }

  constructor(options: CommandsServiceOptions) {
    this.#options = options
    this.#store = new CommandStore(options.db)
    this.#probe = options.probe ?? cliProbe(options.cli)
    this.#now = options.now ?? (() => new Date())
    this.#newId = options.newId ?? randomUUID
  }

  // ---- reading -------------------------------------------------------------------------------

  /** The catalogue for a project, with what it can run now (GET /actions). */
  async actions(projectId: string): Promise<ActionSpec[]> {
    const project = this.#project(projectId)
    const capabilities = project.mode === 'operate' ? await this.#capabilities(project) : null
    const scheduleRefused = !this.#scheduleAllowed(project)
    return ACTION_NAMES.map((name) => {
      const def = actionDef(name)
      const reason =
        capabilities === null
          ? 'observe-only'
          : scheduleRefused && SCHEDULE_ACTIONS.includes(name)
            ? 'sandbox'
            : missing(def.capability, capabilities)
      return {
        name,
        label: def.label,
        lock: def.lock,
        capability: def.capability,
        consequence: def.consequence,
        confirm: def.confirm,
        available: reason === null,
        unavailableReason: reason,
      }
    })
  }

  /** Whether the project's Ratchet can do what `capability` names. */
  async can(projectId: string, capability: CapabilityName): Promise<boolean> {
    const project = this.#project(projectId)
    return project.mode === 'operate' && missing(capability, await this.#capabilities(project)) === null
  }

  /** Commands still to run and the newest finished ones, newest first. */
  list(projectId: string, limit = 100): Command[] {
    return this.#store.recent(projectId, limit).map((row) => this.#view(row))
  }

  get(projectId: string, id: string): Command {
    return this.#view(this.#row(projectId, id))
  }

  /** Be told of every change of every command (the `commands` topic). */
  onChange(listener: (command: Command) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  // ---- changing ------------------------------------------------------------------------------

  /** Store a command and start its lane. Refuses what this project cannot run (SEC-2, §7.3). */
  async issue(
    projectId: string,
    request: IssueCommandRequest,
    who: { actor: string; via?: 'ui' | 'console' },
  ): Promise<Command> {
    const project = this.#project(projectId)
    if (project.mode !== 'operate') throw new CommandsError('observe_only', `project ${projectId} is observe-only`)
    if (SCHEDULE_ACTIONS.includes(request.action) && !this.#scheduleAllowed(project))
      throw new CommandsError('forbidden', SANDBOX_NO_TIMER, { reason: 'sandbox' })
    const def = actionDef(request.action)
    // A request refused for its parameters starts no Ratchet process, `version` included (TESTING §4.3).
    const checked = await this.#validate(project, request.action, request.params)
    const capability = neededBy(def, checked)
    const lacking = capability === null ? null : missing(capability, await this.#capabilities(project))
    if (lacking !== null) {
      throw new CommandsError(
        'missing_capability',
        `this project’s Ratchet cannot ${def.label.toLowerCase()} (${capability}); a newer release of it can`,
        { reason: lacking },
      )
    }
    const params = await this.#resolveAll(project, request.action, checked)
    const seen = Object.fromEntries(Object.entries(request.seen ?? {}).map(([key, value]) => [key, String(value)]))
    const row = this.#store.insert({
      id: this.#newId(),
      projectId,
      action: request.action,
      params,
      shown: this.#shown(def, params),
      targets: def.targets(params as never),
      lock: def.lock,
      actor: who.actor,
      via: who.via ?? request.via ?? 'ui',
      seen,
      createdAt: this.#now().toISOString(),
    })
    this.#emit(row)
    this.#kick(projectId)
    return this.#view(row)
  }

  /** Cancel a command that has not started (ruling 23). Resolves with the command as it ended up. */
  async cancel(projectId: string, id: string): Promise<Command> {
    const row = this.#row(projectId, id)
    if (FINAL.has(row.state))
      throw new CommandsError('conflict', 'the command has already finished', { reason: 'finished' })
    if (row.state === 'running')
      throw new CommandsError('conflict', 'the command has started and holds the lock or is about to', {
        reason: 'started',
      })
    // In Ratchet's inbox (FL-1): withdrawn there, whether or not a child of ours still waits for it.
    if (row.waitingFor?.kind === 'inbox') return this.#view(await this.#withdraw(row, row.waitingFor.request))
    const active = this.#active.get(id)
    if (active === undefined || active.child === null) {
      const done = this.#finish(row, 'cancelled', ownResult('interrupted', 'cancelled', 'cancelled before it started'))
      active?.controller.abort()
      return this.#view(done)
    }
    await this.#interrupt(active, active.child, { kind: 'cancel' })
    const after = this.#row(projectId, id)
    if (after.state !== 'cancelled') throw lateConflict(after, 'cancelled')
    return this.#view(after)
  }

  /** Change the parameters of a command that has not started (NOW-7). */
  async edit(projectId: string, id: string, rawParams: Record<string, unknown>): Promise<Command> {
    const row = this.#row(projectId, id)
    if (row.state !== 'queued' && row.state !== 'waiting-lock') {
      throw new CommandsError('conflict', 'only a command that has not started can be edited', {
        reason: FINAL.has(row.state) ? 'finished' : 'started',
      })
    }
    if (row.waitingFor?.kind === 'inbox') {
      throw new CommandsError(
        'conflict',
        'Ratchet has queued it as it was sent: cancel it and send it again with the change',
        { reason: 'started' },
      )
    }
    const def = actionDef(row.action)
    const params = await this.#prepare(this.#project(projectId), row.action, rawParams)
    const change = { params, shown: this.#shown(def, params), targets: def.targets(params as never) }
    const active = this.#active.get(id)
    if (active === undefined || active.child === null) {
      const edited = this.#store.update(id, change)
      this.#emit(edited)
      return this.#view(edited)
    }
    await this.#interrupt(active, active.child, { kind: 'edit', row: change })
    const after = this.#row(projectId, id)
    if (JSON.stringify(after.params) !== JSON.stringify(params)) throw lateConflict(after, 'edited')
    return this.#view(after)
  }

  // ---- lifecycle -----------------------------------------------------------------------------

  /** Recover after a restart (stop orphaned children, decide what runs again), then start every lane. */
  async start(): Promise<void> {
    this.#stopping = false
    for (const projectId of this.#store.projectsWithPending()) {
      for (const row of this.#store.pending(projectId)) {
        try {
          await this.#recover(row)
        } catch (error) {
          // One command that cannot be settled must not keep the server from starting.
          const reason = error instanceof Error ? error.message : String(error)
          this.#finish(
            row,
            'failed',
            ownResult('interrupted', 'server-restart', `could not be settled after a restart: ${reason}`),
          )
        }
      }
      this.#kick(projectId)
    }
  }

  /**
   * Withdraw a command from Ratchet's inbox (`ratchet command withdraw`, FL-1; no lock): queued or deferred, it is
   * withdrawn and the command is cancelled; once the cycle has started applying it (or settled it) it is not, and
   * the cancel is refused. A child of ours still waiting for it then ends with the withdrawn outcome, which the
   * lane leaves to this cancel.
   */
  async #withdraw(row: CommandRow, request: string): Promise<CommandRow> {
    const project = this.#options.projects(row.projectId)
    if (project === null || project.mode !== 'operate') {
      throw new CommandsError('conflict', 'the project is not in operate mode', { reason: 'started' })
    }
    const active = this.#active.get(row.id)
    // So that the child's withdrawn exit (5) reads as this cancel, not as a signal from outside.
    if (active !== undefined && active.intent === null) active.intent = { kind: 'cancel', done: () => {} }
    const run = await this.#options
      .cli(project)
      .run(project, { command: ['command', 'withdraw'], positionals: [request] })
    const current = this.#store.get(row.id) as CommandRow
    if (run.outcome === 'ok') {
      return FINAL.has(current.state)
        ? current
        : this.#finish(current, 'cancelled', ownResult('interrupted', 'cancelled', WITHDRAWN))
    }
    if (active?.intent?.kind === 'cancel') active.intent = null
    if (FINAL.has(current.state)) return current
    throw new CommandsError(
      'conflict',
      run.code === 'E_TRANSITION_REQUEST'
        ? 'Ratchet has started applying it, or already has: it can no longer be cancelled'
        : `Ratchet could not withdraw it: ${run.message ?? run.code ?? 'no answer'}`,
      { reason: 'started' },
    )
  }

  /**
   * Stop starting Ratchet processes. A child that only waits for the lock is called off (CORE-8; without it,
   * its bounded wait ends) and its command stays waiting for the next start; a child that runs finishes.
   */
  async stop(): Promise<void> {
    this.#stopping = true
    // A command in Ratchet's inbox stays there (calling its child off would withdraw it): the next start asks
    // Ratchet for its outcome or waits on, and stopping does not wait for it.
    const inRatchet = new Set<string>()
    for (const [id, active] of this.#active) {
      const child = active.child
      if (child?.inRatchet) {
        const projectId = this.#store.get(id)?.projectId
        if (projectId !== undefined) inRatchet.add(projectId)
        continue
      }
      if (child === null || child.holding || active.intent !== null) continue
      active.intent = { kind: 'stop', done: () => {} }
      if (child.announces && child.pid !== null) callOffWait(child.pid)
    }
    await Promise.all(
      [...this.#lanes].flatMap(([projectId, lanes]) =>
        Object.entries(lanes).flatMap(([lane, drain]) => (lane === 'lock' && inRatchet.has(projectId) ? [] : [drain])),
      ),
    )
  }

  /** Resolves when no lane of the project is working (for tests and orderly shutdown). */
  async settled(projectId: string): Promise<void> {
    for (;;) {
      const lanes = Object.values(this.#lanes.get(projectId) ?? {})
      if (lanes.length === 0) return
      await Promise.all(lanes)
    }
  }

  // ---- internals -----------------------------------------------------------------------------

  #project(projectId: string): RatchetProject {
    const project = this.#options.projects(projectId)
    if (project === null) throw new CommandsError('not_found', `no project ${projectId}`)
    return project
  }

  #row(projectId: string, id: string): CommandRow {
    const row = this.#store.get(id)
    if (row === null || row.projectId !== projectId) throw new CommandsError('not_found', `no command ${id}`)
    return row
  }

  /** What the project's Ratchet can do: what gates every action, and what this server relies on (`actor`, …). */
  async #capabilities(project: RatchetProject): Promise<Set<string>> {
    return new Set((await this.#options.cli(project).version()).capabilities)
  }

  /** Parameters that pass the schema and the action's own refusals (DIR-3); runs no Ratchet process. */
  async #validate(project: RatchetProject, action: ActionName, raw: unknown): Promise<Record<string, unknown>> {
    const parsed = parseActionParams(action, raw)
    if (!parsed.ok) throw new CommandsError('invalid', parsed.issues.join('; '), parsed.issues)
    const refuse = actionDef(action).refuse
    const refusals = refuse === undefined ? [] : refuse(parsed.params as never, project, await otherSpellings(project))
    if (refusals.length > 0) throw new CommandsError('invalid', refusals.join(' '), refusals)
    return parsed.params
  }

  /** Validate parameters and resolve an `{ all: true }` form to explicit ids (ruling 23). */
  async #prepare(project: RatchetProject, action: ActionName, raw: unknown): Promise<Record<string, unknown>> {
    return this.#resolveAll(project, action, await this.#validate(project, action, raw))
  }

  async #resolveAll(
    project: RatchetProject,
    action: ActionName,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (params.all !== true) return params
    const taskIds = await this.#probe.resolveAll(project, action)
    if (taskIds.length === 0)
      throw new CommandsError('conflict', 'no task is waiting for this action', { reason: 'nothing-to-do' })
    return { taskIds }
  }

  /** The parameters as they are kept and shown (D2.7, ruling 6): the action's own rule, then `redact.ts`. */
  #shown(def: ActionDef<ActionName>, params: Record<string, unknown>): Record<string, unknown> {
    return redactRecord(def.redact ? def.redact(params as never) : params)
  }

  #view(row: CommandRow): Command {
    let position: number | null = null
    if (row.lock === 'lock' && (row.state === 'queued' || row.state === 'waiting-lock')) {
      const waiting = this.#store.pending(row.projectId).filter((other) => other.lock === 'lock')
      position = waiting.findIndex((other) => other.id === row.id) + 1 || null
    }
    return toCommand(row, position)
  }

  #emit(row: CommandRow): void {
    const command = this.#view(row)
    for (const listener of this.#listeners) listener(command)
  }

  #update(id: string, change: Parameters<CommandStore['update']>[1]): CommandRow {
    const row = this.#store.update(id, change)
    this.#emit(row)
    return row
  }

  #finish(row: CommandRow, state: 'done' | 'failed' | 'cancelled', result: CommandResult): CommandRow {
    return this.#update(row.id, {
      state,
      result,
      params: null,
      pid: null,
      waitingFor: null,
      finishedAt: this.#now().toISOString(),
    })
  }

  /** Start the lanes of a project that are not at work. */
  #kick(projectId: string): void {
    if (this.#stopping) return
    const lanes = this.#lanes.get(projectId) ?? {}
    this.#lanes.set(projectId, lanes)
    for (const lane of ['lock', 'free'] as const) {
      if (lanes[lane]) continue
      // Marked before the drain's first look, which may already find nothing and unmark the lane.
      lanes[lane] = Promise.resolve()
      const drain = this.#drain(projectId, lane, lanes)
      if (lanes[lane] !== undefined) lanes[lane] = drain
    }
  }

  /** The next command a lane may run, or null. No-lock commands held by ruling 23 say what they wait for. */
  #next(projectId: string, lane: Lane): CommandRow | null {
    return nextCommand(this.#store.pending(projectId), lane, (row, commandId) => {
      this.#update(row.id, { waitingFor: { kind: 'command', commandId } })
    })
  }

  /**
   * Run a lane's commands until none is left. The lane is unmarked in the same step in which it finds
   * nothing to run, so a command stored at any moment is either found by that look or starts a new drain:
   * none is left behind.
   */
  async #drain(projectId: string, lane: Lane, lanes: Partial<Record<Lane, Promise<void>>>): Promise<void> {
    try {
      for (;;) {
        const row = this.#stopping ? null : this.#next(projectId, lane)
        if (row === null) return
        try {
          await this.#runCommand(row, lane)
        } catch (error) {
          // One command the queue cannot run must not stop the lane (or the server).
          const current = this.#store.get(row.id)
          const reason = error instanceof Error ? error.message : String(error)
          if (current !== null && !FINAL.has(current.state)) {
            this.#finish(
              current,
              'failed',
              ownResult('internal', 'queue-error', `the queue could not run it: ${reason}`),
            )
          }
        }
        // A lock-taking command finishing may release no-lock commands held behind it.
        if (lane === 'lock') this.#kick(projectId)
      }
    } finally {
      delete lanes[lane]
    }
  }

  /**
   * Ask a lane to stop its child for a reason, and wait until the lane has acted on it: the child gave up its
   * wait (the reason is acted on), or it took the lock or ended first (the caller finds the row changed).
   */
  #interrupt(
    active: Active,
    child: Child,
    intent: { kind: 'cancel' } | { kind: 'edit'; row: Pick<CommandRow, 'params' | 'shown' | 'targets'> },
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      if (child.holding) return resolve()
      active.intent?.done()
      active.intent = { ...intent, done: resolve }
      // Without CORE-8 nothing is signalled: the lane acts on the intent when the child's wait ends.
      if (child.announces && child.pid !== null) callOffWait(child.pid)
    })
  }

  async #runCommand(first: CommandRow, lane: Lane): Promise<void> {
    const active: Active = { controller: new AbortController(), child: null, intent: null }
    this.#active.set(first.id, active)
    try {
      await this.#attempts(first.id, lane, active)
    } finally {
      this.#active.delete(first.id)
      // The command ended before the lane could act on an interrupt: whoever asked looks at the row.
      active.intent?.done()
    }
  }

  /** Start Ratchet for a command until it is finished, cancelled, or the server stops. */
  async #attempts(id: string, lane: Lane, active: Active): Promise<void> {
    for (;;) {
      const row = this.#store.get(id)
      if (row === null || FINAL.has(row.state) || row.params === null) return
      if (this.#stopping) return
      const project = this.#options.projects(row.projectId)
      if (project === null || project.mode !== 'operate') {
        this.#finish(row, 'failed', ownResult('blocked', 'observe-only', 'the project is not in operate mode'))
        return
      }
      // Checked again where a command runs, not only where it is issued: a stored or recovered command too.
      if (SCHEDULE_ACTIONS.includes(row.action) && !this.#scheduleAllowed(project)) {
        this.#finish(row, 'failed', ownResult('blocked', 'sandbox', SANDBOX_NO_TIMER))
        return
      }
      const def = actionDef(row.action)
      const capabilities = await this.#capabilities(project)
      const capability = neededBy(def, row.params)
      const lacking = missing(capability, capabilities)
      if (lacking !== null) {
        this.#finish(row, 'failed', ownResult('blocked', lacking, `needs ${capability}`))
        return
      }
      const stale = await staleTarget(this.#probe, project, row)
      if (stale !== null) {
        this.#finish(
          row,
          'failed',
          ownResult('stale', 'stale', `${stale} changed after you saw it; look again before you repeat this`),
        )
        return
      }
      const outcome = this.#once(project, id, lane, active, capabilities)
      if (outcome === null) return
      const ended = await outcome
      if (ended === 'finished') return
      // Not finished: the lock was busy, or the child was stopped on purpose.
      const intent = active.intent
      active.intent = null
      active.controller = new AbortController()
      if (intent?.kind === 'cancel') {
        const current = this.#store.get(id) as CommandRow
        const withdrawn = current.waitingFor?.kind === 'inbox'
        this.#finish(
          current,
          'cancelled',
          ownResult('interrupted', 'cancelled', withdrawn ? WITHDRAWN : 'cancelled while it waited for the lock'),
        )
        intent.done()
        return
      }
      if (intent?.kind === 'stop') return
      if (intent?.kind === 'edit') {
        this.#update(id, intent.row)
        intent.done()
      }
      if (ended === 'lock-busy') await delay(this.#options.retryDelayMs ?? 250, active.controller.signal)
    }
  }

  /**
   * Start one Ratchet process for a command. The row is read again here, synchronously, and nothing awaits
   * between that read and the spawn, so a cancel or an edit made while the lane was busy is never missed.
   * Returns null when the command no longer needs to run.
   */
  #once(
    project: RatchetProject,
    id: string,
    lane: Lane,
    active: Active,
    capabilities: ReadonlySet<string>,
  ): Promise<'finished' | 'lock-busy' | 'stopped'> | null {
    const row = this.#store.get(id)
    if (row === null || FINAL.has(row.state) || row.params === null || active.controller.signal.aborted) return null
    return this.#spawn(project, row, lane, active, capabilities)
  }

  async #spawn(
    project: RatchetProject,
    row: CommandRow,
    lane: Lane,
    active: Active,
    capabilities: ReadonlySet<string>,
  ): Promise<'finished' | 'lock-busy' | 'stopped'> {
    const def = actionDef(row.action)
    const dir = join(this.#options.dataDir, 'commands', row.id)
    const announces = lane === 'lock' && capabilities.has('lock.calloff')
    const child: Child = { pid: null, announces, holding: false, inRatchet: row.waitingFor?.kind === 'inbox' }
    let run: Awaited<ReturnType<RatchetCli['run']>>
    // Creating an argument file may succeed even if building the next argument
    // or recording the command fails. Give those paths the same cleanup as spawn.
    try {
      let files = 0
      const file = (content: string) => {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        const path = join(dir, `${++files}.txt`)
        writeFileSync(path, content, { mode: 0o600 })
        return path
      }
      const call = def.invoke(row.params as never, { actor: row.actor, file })
      const shownCall = def.invoke(row.shown as never, { actor: row.actor, file: () => '‹file›' })
      const extra = {
        ...(capabilities.has('actor') ? { by: row.actor, request: row.id } : {}),
        ...(announces ? { [ANNOUNCE_LOCK]: true } : {}),
      }
      const lockWait = this.#options.lockWaitSeconds ?? 60
      const wait = lane !== 'lock' ? null : announces ? lockWait : Math.min(lockWait, BASELINE_WAIT_SECONDS)
      const shownArgv = redactRecord(
        buildArgv(project, { ...shownCall, options: { ...shownCall.options, ...extra }, wait }),
      )
      // A child that announces the lock is `running` only once it says it took it; any other from its start.
      const keeps = announces || row.state === 'waiting-lock'
      this.#update(row.id, {
        state: keeps ? row.state : 'running',
        waitingFor: keeps ? row.waitingFor : null,
        tries: row.tries + 1,
        startedAt: row.startedAt ?? this.#now().toISOString(),
        argv: shownArgv,
      })
      active.child = child
      run = await this.#options.cli(project).run(
        project,
        { ...call, options: { ...call.options, ...extra }, wait },
        {
          signal: active.controller.signal,
          tag: row.id,
          onSpawn: (pid) => {
            child.pid = pid
            this.#update(row.id, { pid })
          },
          onStderrLine: (line) => {
            if (announces && tookLock(line)) {
              child.holding = true
              this.#update(row.id, { state: 'running', waitingFor: null })
              // It runs now: a cancel or an edit asked for meanwhile is refused (ruling 23).
              const intent = active.intent
              active.intent = null
              intent?.done()
              return
            }
            const request = queuedRequest(line)
            if (request !== null) {
              child.inRatchet = true
              this.#update(row.id, {
                state: 'waiting-lock',
                waitingFor: { kind: 'inbox', request, deferred: false, since: this.#now().toISOString() },
              })
              return
            }
            const holder = waitingHolder(line)
            if (holder === undefined) return
            this.#update(row.id, {
              state: 'waiting-lock',
              waitingFor: { kind: 'lock', holderPid: holder, holderMode: null, since: this.#now().toISOString() },
            })
          },
        },
      )
    } finally {
      active.child = null
      rmSync(dir, { recursive: true, force: true })
    }
    const current = this.#store.get(row.id) as CommandRow
    // Withdrawn from Ratchet's inbox by a cancel meanwhile: the cancel has settled the command.
    if (FINAL.has(current.state)) return 'finished'
    if (run.outcome === 'lock-busy') {
      // Still in Ratchet's inbox when the wait ran out (FL-1): the next start resumes the same request.
      const held = waitingRequest(run.document)
      const since = current.waitingFor?.kind === 'inbox' ? current.waitingFor.since : null
      this.#update(row.id, {
        state: 'waiting-lock',
        pid: null,
        ...(held === null
          ? {}
          : { waitingFor: { kind: 'inbox' as const, ...held, since: since ?? this.#now().toISOString() } }),
      })
      return 'lock-busy'
    }
    // Interrupted before it said it took the lock: it changed nothing (CORE-8).
    const calledOff = run.outcome === 'interrupted' && announces && !child.holding
    if (calledOff && active.intent !== null) {
      this.#update(row.id, { state: active.intent.kind === 'edit' ? 'queued' : 'waiting-lock', pid: null })
      return 'stopped'
    }
    // In Ratchet's hands and ended 5 with no cancel of ours: withdrawn by someone else, or its application cut
    // short (FL-1 `interrupted`, it may be partly applied). Ratchet's record says which.
    if (run.outcome === 'interrupted' && child.inRatchet) {
      const held = await this.#probe.request(project, row.id).catch(() => null)
      if (held === null) {
        // Never "nothing was changed": that is what a cut-short application must not be told.
        this.#finish(current, 'failed', ownResult('interrupted', 'unknown', UNREADABLE_RECORD))
        return 'finished'
      }
      this.#resume(current, held)
      return FINAL.has((this.#store.get(row.id) as CommandRow).state) ? 'finished' : 'lock-busy'
    }
    // What Ratchet printed is kept and shown only after redaction (ruling 6: the command audit).
    const plain = stripArgv(run)
    const result = redactRecord(def.redactResult ? def.redactResult(plain, row.params as never) : plain)
    if (run.outcome === 'interrupted') {
      // A signal from outside this queue (it never sends SIGTERM).
      this.#finish(current, 'failed', {
        ...result,
        message: calledOff
          ? 'stopped by a signal from outside while it waited for the lock; nothing was changed'
          : 'stopped by a signal from outside while it ran; check what it changed before repeating it',
      })
      return 'finished'
    }
    if (run.code === 'E_USAGE_ESCALATION_RESOLVED') {
      this.#finish(current, 'failed', { ...result, outcome: 'stale' })
    } else {
      this.#finish(current, run.outcome === 'ok' || run.outcome === 'no' ? 'done' : 'failed', result)
    }
    return 'finished'
  }

  /**
   * After a restart, a command the previous server had started is settled before anything runs again:
   *
   * - an orphaned child that still waits for the lock is called off (CORE-8; that changes nothing); one that
   *   runs is given time to finish;
   * - with request ids (CORE-1) the journal says whether the command made its change: if it did, the command
   *   is done; if not, it runs again;
   * - without them, a command whose last child the server saw end after only waiting runs again, and any
   *   other is reported as unknown, never repeated. So is one whose child still runs.
   */
  async #recover(row: CommandRow): Promise<void> {
    const pid = row.pid
    if (row.state === 'queued' && pid === null) return
    // Only an operate-mode project is asked anything: for an observe-only one this server starts no Ratchet
    // process at all (SEC-2), not even `version`. Its command is then settled below without the journal.
    const project = this.#options.projects(row.projectId)
    const operable = project !== null && project.mode === 'operate'
    const capabilities = operable ? await this.#capabilities(project) : new Set<string>()
    // Ratchet may hold it in its inbox (FL-1), whatever became of our child: Ratchet is asked first, and that
    // child is never called off (SIGUSR2 would withdraw the request).
    if (operable && capabilities.has('commands.inbox') && row.state !== 'running') {
      const held = await this.#probe.request(project, row.id)
      if (held !== null) {
        this.#resume(row, held)
        return
      }
    }
    const ended = await settleOrphan(row)
    // Request ids (CORE-1) are found with `ratchet journal`, a read of CORE-7 (`json.v2`).
    const findable = capabilities.has('actor') && capabilities.has('json.v2')
    const found = operable && ended && findable ? await this.#probe.findRequest(project, row.id) : 'unknown'
    if (found !== 'unknown' && found !== null) {
      const seq = typeof found.seq === 'number' ? found.seq : null
      this.#finish(row, 'done', {
        outcome: 'ok',
        exitCode: null,
        code: null,
        message: `finished while the server was restarting${seq === null ? '' : ` (journal event ${seq})`}`,
        document: redactJournalEvent(found),
        stderrTail: '',
        ms: null,
      })
      return
    }
    // No pid: the server saw its last child end after only waiting (or it never started one).
    if (found === null || (row.state !== 'running' && pid === null)) {
      this.#update(row.id, { state: 'queued', pid: null })
      return
    }
    this.#finish(
      row,
      'failed',
      ownResult(
        'interrupted',
        'server-restart',
        ended
          ? 'the server stopped while this command ran or waited; whether it took effect is not known: check the activity feed before repeating it'
          : `the command was still running ${Math.round(RECOVERY_WAIT_MS / 1000)} s after the server restarted (process ${pid}); check the activity feed for its outcome`,
      ),
    )
  }

  /**
   * A command Ratchet holds in its inbox (FL-1), after a restart or an unexplained end of its child: settled with
   * Ratchet's own outcome (the command's exit code and output, as a live run gives them; withdrawn; or cut short
   * while applied), or waited for again with the same request id, which resumes it rather than queueing it twice.
   */
  #resume(row: CommandRow, held: InboxRequest): void {
    if (held.state === 'refused' && held.reason?.startsWith('withdrawn')) {
      this.#finish(row, 'cancelled', ownResult('interrupted', 'cancelled', WITHDRAWN))
      return
    }
    if ((held.state === 'applied' || held.state === 'refused') && held.outcome !== null) {
      const def = actionDef(row.action)
      const plain = classifyExit(held.outcome.code, held.outcome.stdout, held.outcome.stderr)
      const result = redactRecord(
        def.redactResult && row.params !== null ? def.redactResult(plain, row.params as never) : plain,
      )
      this.#finish(row, plain.outcome === 'ok' || plain.outcome === 'no' ? 'done' : 'failed', result)
      return
    }
    if (held.state === 'interrupted') {
      this.#finish(
        row,
        'failed',
        ownResult('interrupted', 'interrupted', `${PARTLY_APPLIED}${held.reason ? ` (${held.reason})` : ''}`),
      )
      return
    }
    if (held.state === 'refused') {
      this.#finish(row, 'failed', ownResult('interrupted', 'server-restart', held.reason ?? 'Ratchet refused it'))
      return
    }
    this.#update(row.id, {
      state: 'waiting-lock',
      pid: null,
      waitingFor: { kind: 'inbox', request: row.id, deferred: held.state === 'deferred', since: held.queuedAt },
    })
  }
}

/** A run's result as the queue keeps it. */
function stripArgv(run: CommandResult & { argv?: unknown }): CommandResult {
  const { argv: _argv, ...result } = run
  return result
}
