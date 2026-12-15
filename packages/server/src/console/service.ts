/**
 * Operator-console sessions (PRODUCT GDN-6; ARCHITECTURE §13; WP G3). A session is a stored conversation
 * and, while someone talks to it, one Claude Code process (`agent.ts`) whose only tools are this server's
 * `read` and `propose_action`, served on a loopback MCP endpoint whose path holds the session's secret.
 *
 * - `read` GETs this project's read routes in-process (`ServerContext.request`), never another project's.
 * - `propose_action` stores a card; nothing runs. Confirming the card issues an ordinary command through
 *   the queue, attributed to the user with `via: console` (ruling 24). Dismissing it runs nothing.
 * - A conversation survives the server: the next message starts the agent again with `--resume`; if Claude
 *   Code cannot resume, a new agent is started and given the conversation so far.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  ACTION_NAMES,
  type ActionName,
  type Command,
  type CommandTarget,
  type ConsoleConversation,
  type ConsoleEvent,
  type ConsoleMessage,
  type ConsoleModel,
  type ConsoleProposal,
  type ConsoleSession,
  parseActionParams,
} from '@ratchet-ui/shared'
import { actionDef } from '../commands/catalogue.ts'
import { CommandsError, type CommandsService } from '../commands/service.ts'
import type { ProjectContext, ServerContext } from '../module.ts'
import { stateLayout } from '../ratchet/paths.ts'
import { directiveRevision } from '../ratchet/revision.ts'
import { otherSpellings } from '../ratchet/spellings.ts'
import { redactText } from '../redact.ts'
import { type AgentOutput, ConsoleAgent } from './agent.ts'
import { answerMcp, type ToolAnswer } from './mcp.ts'
import { LOCAL_ZONE, systemPrompt, timeNote } from './prompt.ts'
import { ConsoleStore, type StoredSession } from './store.ts'
import { commandLine, readTarget } from './tools.ts'

export interface ConsoleServiceOptions {
  readonly db: DatabaseSync
  /** The server's data directory; sessions work in `console/<session>/` there. */
  readonly dataDir: string
  readonly server: ServerContext
  /** The command queue (the commands module's service), for confirmed proposals. */
  readonly commands: () => CommandsService | null
  /** The `claude` executable; tests pass a scripted one. */
  readonly claude?: string
  readonly model?: ConsoleModel
  /** Stop an agent this long after its last answer (it resumes on the next message). Default 10 min. */
  readonly idleMs?: number
  readonly env?: NodeJS.ProcessEnv
  /** The person's time zone, for the times the console gives. Default: the server's. */
  readonly timeZone?: string
}

/** A refusal of a console request, with the protocol error code it answers with. */
export class ConsoleError extends Error {
  readonly code: 'invalid' | 'not_found' | 'conflict' | 'forbidden' | 'internal'
  constructor(code: ConsoleError['code'], message: string) {
    super(message)
    this.code = code
  }
}

/** A message before the store numbers and dates it. */
type NewMessage = ConsoleMessage extends infer M
  ? M extends ConsoleMessage
    ? Omit<M, 'id' | 'seq' | 'at'>
    : never
  : never

/**
 * What the project's live index says about an action's tasks and questions now, as the command queue's
 * `seen` (NOW-3): a task's `updatedAt`, a question's status. Ratchet's own decisions (`discovery:…`) are
 * left to the queue's own check.
 */
async function seenOf(context: ProjectContext, targets: readonly CommandTarget[]): Promise<Record<string, string>> {
  const seen: Record<string, string> = {}
  for (const target of targets) {
    if (target.id === null) continue
    if (target.kind === 'task') {
      const updatedAt = context.index.task(target.id)?.task.updatedAt
      if (updatedAt) seen[`task:${target.id}`] = updatedAt
    } else if (target.kind === 'question' && !target.id.startsWith('discovery:')) {
      const question = context.index.view().questions.find((q) => q.id === target.id)
      if (question !== undefined) seen[`question:${target.id}`] = question.status
    } else if (target.kind === 'directives' && (target.id === 'decisions' || target.id === 'lessons')) {
      // A text that replaces the decisions or lessons is refused if the file changes before it is confirmed.
      const bytes = await context.files.read(stateLayout(context.project.stateDir)[target.id])
      seen[`directives:${target.id}`] = directiveRevision(bytes)
    }
  }
  return seen
}

/** The most of a read route's answer the agent is given at once. */
const READ_LIMIT = 40_000

interface Live {
  agent: ConsoleAgent
  /** The agent printed its start line (so a resume worked). */
  started: boolean
  resumed: boolean
  idle: NodeJS.Timeout | null
  /** The message that started it, to send again if a resume fails. */
  first: string
}

export class ConsoleService {
  readonly #options: ConsoleServiceOptions
  readonly #store: ConsoleStore
  readonly #live = new Map<string, Live>()
  readonly #listeners = new Map<string, Set<(event: ConsoleEvent) => void>>()
  /** What happened to proposals since the agent last heard from the user, told with the next message. */
  readonly #news = new Map<string, string[]>()
  /** Proposals whose confirmation is being queued. */
  readonly #confirming = new Set<string>()
  #mcp: Server | null = null
  #mcpBase = ''

  constructor(options: ConsoleServiceOptions) {
    this.#options = options
    this.#store = new ConsoleStore(options.db)
  }

  // ---- lifecycle -----------------------------------------------------------------------------

  async start(): Promise<void> {
    for (const stored of this.#store.thinking()) {
      this.#update(stored.session.id, { state: 'idle', problem: null })
      this.#add(stored.session.id, {
        kind: 'notice',
        tone: 'warn',
        text: 'The server restarted while the console was answering. Ask again if an answer is missing.',
      })
    }
    this.#mcp = createServer((request, response) => void this.#serveMcp(request, response))
    await new Promise<void>((resolve) => this.#mcp?.listen(0, '127.0.0.1', resolve))
    this.#mcpBase = `http://127.0.0.1:${(this.#mcp.address() as AddressInfo).port}/mcp/`
  }

  async stop(): Promise<void> {
    await Promise.all([...this.#live.keys()].map((id) => this.#stopAgent(id)))
    await new Promise<void>((resolve) => (this.#mcp === null ? resolve() : this.#mcp.close(() => resolve())))
    this.#mcp = null
  }

  // ---- reading -------------------------------------------------------------------------------

  list(projectId: string): ConsoleSession[] {
    return this.#store.list(projectId)
  }

  conversation(projectId: string, sessionId: string): ConsoleConversation {
    const stored = this.#session(projectId, sessionId)
    return { session: stored.session, messages: this.#store.messages(sessionId) }
  }

  /** Be told of every change of a session (the `console` topic). */
  subscribe(sessionId: string, listener: (event: ConsoleEvent) => void): () => void {
    const set = this.#listeners.get(sessionId) ?? new Set()
    set.add(listener)
    this.#listeners.set(sessionId, set)
    return () => set.delete(listener)
  }

  // ---- talking -------------------------------------------------------------------------------

  /** Start a conversation with its first message. */
  create(projectId: string, text: string, author: string): ConsoleConversation {
    this.#project(projectId)
    const now = this.#now()
    const id = randomUUID()
    this.#store.create({
      session: {
        id,
        projectId,
        title: text.replace(/\s+/g, ' ').trim().slice(0, 80),
        model: this.#options.model ?? 'sonnet',
        createdAt: now,
        updatedAt: now,
        state: 'idle',
        problem: null,
      },
      agentId: randomUUID(),
      agentUsed: false,
      secret: randomBytes(24).toString('hex'),
    })
    this.say(projectId, id, text, author)
    return this.conversation(projectId, id)
  }

  /** Send the user's message; the agent answers through the topic. */
  say(projectId: string, sessionId: string, text: string, author: string): void {
    const stored = this.#session(projectId, sessionId)
    if (stored.session.state === 'thinking')
      throw new ConsoleError('conflict', 'The console is still answering; wait for it or stop it first.')
    this.#add(sessionId, { kind: 'user', text, author })
    const news = this.#news.get(sessionId) ?? []
    this.#news.delete(sessionId)
    const notes = [timeNote(this.#options.server.now(), this.#zone), ...news].map((item) => `(${item})`).join('\n')
    const line = `${notes}\n\n${text}`
    this.#update(sessionId, { state: 'thinking', problem: null })
    const live = this.#live.get(sessionId)
    if (live?.agent.alive) {
      if (live.idle !== null) clearTimeout(live.idle)
      live.idle = null
      live.agent.say(line)
      return
    }
    this.#launch(this.#store.get(sessionId) as StoredSession, line, stored.agentUsed)
  }

  /** Stop the agent's current answer. The conversation stays; the next message resumes it. */
  async interrupt(projectId: string, sessionId: string): Promise<void> {
    this.#session(projectId, sessionId)
    await this.#stopAgent(sessionId)
    this.#update(sessionId, { state: 'idle', problem: null })
    this.#add(sessionId, {
      kind: 'notice',
      tone: 'info',
      text: 'Stopped. The next message continues the conversation.',
    })
  }

  // ---- proposals -----------------------------------------------------------------------------

  /** Confirm a proposed action: it becomes an ordinary command, attributed to the user, `via: console`. */
  async confirm(projectId: string, sessionId: string, messageId: string, actor: string): Promise<Command> {
    const proposal = this.#proposal(projectId, sessionId, messageId)
    const commands = this.#options.commands()
    if (commands === null) throw new ConsoleError('internal', 'the command queue is not running')
    // Queuing may wait (ids of an `all` action, the capabilities after a start): a second confirmation in
    // that window must not queue the action twice.
    if (this.#confirming.has(messageId)) throw new ConsoleError('conflict', 'This proposal is being confirmed.')
    this.#confirming.add(messageId)
    let command: Command
    try {
      command = await commands.issue(
        projectId,
        { action: proposal.action, params: proposal.params, seen: proposal.seen, via: 'console' },
        { actor, via: 'console' },
      )
    } catch (error) {
      if (!(error instanceof CommandsError)) throw error
      this.#decide(sessionId, proposal, { state: 'refused', problem: error.message, commandId: null, actor })
      throw new ConsoleError(error.status === 403 ? 'forbidden' : 'conflict', error.message)
    } finally {
      this.#confirming.delete(messageId)
    }
    this.#decide(sessionId, proposal, { state: 'confirmed', problem: null, commandId: command.id, actor })
    this.#tell(
      sessionId,
      `The user confirmed your proposal "${proposal.label}"; it was queued as command ${command.id}.`,
    )
    return command
  }

  /** Dismiss a proposed action: nothing runs. */
  dismiss(projectId: string, sessionId: string, messageId: string, actor: string): void {
    const proposal = this.#proposal(projectId, sessionId, messageId)
    this.#decide(sessionId, proposal, { state: 'dismissed', problem: null, commandId: null, actor })
    this.#tell(sessionId, `The user dismissed your proposal "${proposal.label}"; it did not run.`)
  }

  // ---- internals: sessions and messages --------------------------------------------------------

  get #zone(): string {
    return this.#options.timeZone ?? LOCAL_ZONE
  }

  #now(): string {
    return this.#options.server.now().toISOString()
  }

  #project(projectId: string): ProjectContext {
    const context = this.#options.server.project(projectId)
    if (context === null) throw new ConsoleError('not_found', `No project ${projectId}.`)
    return context
  }

  #session(projectId: string, sessionId: string): StoredSession {
    const stored = this.#store.get(sessionId)
    if (stored === null || stored.session.projectId !== projectId)
      throw new ConsoleError('not_found', 'No such conversation.')
    return stored
  }

  #proposal(projectId: string, sessionId: string, messageId: string): ConsoleProposal {
    this.#session(projectId, sessionId)
    const message = this.#store.message(sessionId, messageId)
    if (message === null || message.kind !== 'proposal') throw new ConsoleError('not_found', 'No such proposal.')
    if (message.state !== 'proposed') throw new ConsoleError('conflict', `This proposal was already ${message.state}.`)
    return message
  }

  #emit(sessionId: string, event: ConsoleEvent): void {
    for (const listener of this.#listeners.get(sessionId) ?? []) listener(event)
  }

  #update(
    sessionId: string,
    change: { state?: ConsoleSession['state']; problem?: string | null; agentUsed?: boolean },
  ) {
    const stored = this.#store.update(sessionId, { ...change, updatedAt: this.#now() })
    this.#emit(sessionId, { type: 'session', session: stored.session })
    return stored
  }

  /** Store and publish a new message; returns it. */
  #add(sessionId: string, body: NewMessage): ConsoleMessage {
    const message: ConsoleMessage = { ...body, id: randomUUID(), seq: this.#store.nextSeq(sessionId), at: this.#now() }
    this.#store.addMessage(sessionId, message)
    this.#emit(sessionId, { type: 'message', message })
    return message
  }

  #decide(
    sessionId: string,
    proposal: ConsoleProposal,
    decision: { state: ConsoleProposal['state']; problem: string | null; commandId: string | null; actor: string },
  ): void {
    const next: ConsoleProposal = {
      ...proposal,
      state: decision.state,
      problem: decision.problem,
      commandId: decision.commandId,
      decidedBy: decision.actor,
      decidedAt: this.#now(),
    }
    this.#store.replaceMessage(sessionId, next)
    this.#emit(sessionId, { type: 'message', message: next })
  }

  #tell(sessionId: string, news: string): void {
    this.#news.set(sessionId, [...(this.#news.get(sessionId) ?? []), news])
  }

  // ---- internals: the agent --------------------------------------------------------------------

  #launch(stored: StoredSession, line: string, resume: boolean): void {
    const sessionId = stored.session.id
    const context = this.#project(stored.session.projectId)
    const cwd = join(this.#options.dataDir, 'console', sessionId)
    mkdirSync(cwd, { recursive: true, mode: 0o700 })
    const agent = new ConsoleAgent(
      {
        claude: this.#options.claude ?? 'claude',
        model: stored.session.model,
        cwd,
        sessionId: stored.agentId,
        resume,
        mcpUrl: `${this.#mcpBase}${stored.secret}`,
        systemPrompt: systemPrompt(context.project, context.mode, this.#zone),
      },
      (output) => this.#onOutput(sessionId, output),
      this.#options.env,
    )
    this.#live.set(sessionId, { agent, started: false, resumed: resume, idle: null, first: line })
    this.#update(sessionId, { agentUsed: true })
    agent.say(line)
  }

  #onOutput(sessionId: string, output: AgentOutput): void {
    const live = this.#live.get(sessionId)
    switch (output.type) {
      case 'started':
        if (live) live.started = true
        return
      case 'text':
        this.#add(sessionId, { kind: 'assistant', text: output.text })
        return
      case 'turn-end': {
        if (output.isError)
          this.#add(sessionId, {
            kind: 'notice',
            tone: 'bad',
            text: `The console stopped with an error: ${output.text ?? 'no detail'}`,
          })
        this.#update(sessionId, { state: 'idle', problem: null })
        if (live) {
          live.idle = setTimeout(() => void this.#stopAgent(sessionId), this.#options.idleMs ?? 600_000)
          live.idle.unref()
        }
        return
      }
      case 'exit': {
        if (live === undefined || this.#live.get(sessionId)?.agent !== live.agent) return
        this.#live.delete(sessionId)
        if (live.idle !== null) clearTimeout(live.idle)
        const stored = this.#store.get(sessionId)
        if (stored === null || stored.session.state !== 'thinking') return
        if (live.resumed && !live.started) {
          // Claude Code could not resume (its session file is gone): start afresh with the conversation so far.
          this.#add(sessionId, {
            kind: 'notice',
            tone: 'info',
            text: 'The console started again and was given the conversation so far.',
          })
          this.#launch(
            { ...stored, agentId: this.#renewAgent(sessionId) },
            this.#withHistory(sessionId, live.first),
            false,
          )
          return
        }
        const lines = output.stderr.split('\n').filter((line) => line.trim() !== '')
        const problem =
          lines.find((line) => /error/i.test(line)) ?? lines.at(-1) ?? `it exited (${output.code ?? output.signal})`
        // A line of Claude Code's own stderr may quote a key or a token: mask it like every other text shown (SEC-5).
        this.#update(sessionId, {
          state: 'failed',
          problem: `The console stopped unexpectedly: ${redactText(problem)}`,
        })
        return
      }
    }
  }

  /** A fresh Claude Code session id for a session whose old one cannot be resumed. */
  #renewAgent(sessionId: string): string {
    const id = randomUUID()
    this.#store.renewAgent(sessionId, id)
    return id
  }

  /** The conversation so far, as a preface to the message that could not be resumed. */
  #withHistory(sessionId: string, line: string): string {
    const lines = this.#store
      .messages(sessionId)
      .slice(0, -1)
      .slice(-40)
      .flatMap((message) => {
        if (message.kind === 'user') return [`User: ${message.text}`]
        if (message.kind === 'assistant') return [`You: ${message.text}`]
        if (message.kind === 'proposal') return [`You proposed ${message.action} (${message.state}).`]
        return []
      })
    return `The conversation so far (you were restarted and lost it):\n${lines.join('\n').slice(-12_000)}\n\nThe user now says:\n${line}`
  }

  async #stopAgent(sessionId: string): Promise<void> {
    const live = this.#live.get(sessionId)
    if (live === undefined) return
    this.#live.delete(sessionId)
    if (live.idle !== null) clearTimeout(live.idle)
    await live.agent.stop()
  }

  // ---- internals: the MCP endpoint and its two tools ------------------------------------------

  async #serveMcp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const secret = /^\/mcp\/([0-9a-f]{48})$/.exec(request.url ?? '')?.[1]
    const stored = secret === undefined ? null : this.#store.bySecret(secret)
    if (stored === null) {
      response.writeHead(404).end()
      return
    }
    if (request.method !== 'POST') {
      response.writeHead(405, { allow: 'POST' }).end()
      return
    }
    let body = ''
    for await (const chunk of request) {
      body += chunk
      if (body.length > 1_000_000) {
        response.writeHead(413).end()
        return
      }
    }
    let message: unknown
    try {
      message = JSON.parse(body)
    } catch {
      response
        .writeHead(400, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }))
      return
    }
    const tools = {
      read: (input: { path: string }) => this.#read(stored, input.path),
      propose: (input: { action: string; params: Record<string, unknown>; reason: string }) =>
        this.#propose(stored, input),
    }
    const answer = await answerMcp(message, tools)
    if (answer === null) {
      response.writeHead(202).end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer))
  }

  async #read(stored: StoredSession, path: string): Promise<ToolAnswer> {
    const sessionId = stored.session.id
    const target = readTarget(stored.session.projectId, path)
    const request = this.#options.server.request
    if (target === null || request === undefined) {
      const note = target === null ? 'not a read route of this project' : 'reading is not available'
      this.#add(sessionId, { kind: 'read', path, ok: false, note })
      return {
        text: `Cannot read "${path}": ${note}. Use a path under this project such as "" or "/tasks/T0001".`,
        isError: true,
      }
    }
    const response = await request(target)
    const text = await response.text()
    if (!response.ok) {
      let note = `the server answered ${response.status}`
      try {
        note = (JSON.parse(text) as { error: { message: string } }).error.message
      } catch {
        // keep the status
      }
      this.#add(sessionId, { kind: 'read', path, ok: false, note })
      return { text: `Cannot read "${path}": ${note}`, isError: true }
    }
    this.#add(sessionId, { kind: 'read', path, ok: true, note: null })
    return text.length > READ_LIMIT
      ? {
          text: `${text.slice(0, READ_LIMIT)}\n[cut: ${text.length - READ_LIMIT} more characters; ask for a narrower page]`,
          isError: false,
        }
      : { text, isError: false }
  }

  async #propose(
    stored: StoredSession,
    input: { action: string; params: Record<string, unknown>; reason: string },
  ): Promise<ToolAnswer> {
    const { projectId, id: sessionId } = stored.session
    const context = this.#project(projectId)
    const refuse = (text: string): ToolAnswer => ({ text, isError: true })
    if (context.mode !== 'operate')
      return refuse('This project is observed only: no action can be proposed. Explain what the user could do instead.')
    if (!(ACTION_NAMES as readonly string[]).includes(input.action))
      return refuse(`There is no action "${input.action}". Read "/actions" for the actions this project offers.`)
    const action = input.action as ActionName
    const commands = this.#options.commands()
    const spec = commands === null ? undefined : (await commands.actions(projectId)).find((a) => a.name === action)
    if (spec?.unavailableReason === 'sandbox')
      return refuse(
        `"${action}" is not offered: this is a sandbox project, whose cycles are run by its test or demo, never by a timer.`,
      )
    if (spec === undefined || !spec.available)
      return refuse(`This project cannot run "${action}" (its Ratchet lacks the capability).`)
    const parsed = parseActionParams(action, input.params)
    if (!parsed.ok) return refuse(`The parameters are not right: ${parsed.issues.join('; ')}`)
    const def = actionDef(action)
    const refusals =
      def.refuse === undefined
        ? []
        : def.refuse(parsed.params as never, context.project, await otherSpellings(context.project))
    if (refusals.length > 0) return refuse(refusals.join(' '))
    const actor = `ui:${this.#options.server.user}`
    const message = this.#add(sessionId, {
      kind: 'proposal',
      action,
      params: parsed.params,
      reason: input.reason.trim() || 'No reason given.',
      label: spec.label,
      consequence: spec.consequence,
      command: commandLine(action, parsed.params, context.project, actor),
      state: 'proposed',
      seen: await seenOf(context, def.targets(parsed.params as never)),
      problem: null,
      commandId: null,
      decidedBy: null,
      decidedAt: null,
    })
    return {
      text: `Proposed to the user as card ${message.id}. It runs only if they confirm it; you will be told. Do not say it was done.`,
      isError: false,
    }
  }
}
