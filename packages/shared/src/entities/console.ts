/**
 * The operator console (PRODUCT GDN-6, ARCHITECTURE §13): a persistent chat with an agent that can read
 * what this interface shows and propose actions. A proposal is a card the user confirms; the agent cannot
 * change Ratchet's state by itself, and a confirmed proposal is an ordinary command attributed to the user
 * (`via: console`, ruling 24). Owned by lane G.
 */
import * as v from 'valibot'
import { ActionNameSchema, ActorSchema } from './commands.ts'

/** Models the console may run on: cloud models only, never the workers' local model (F14). */
export const CONSOLE_MODELS = ['sonnet', 'haiku'] as const
export type ConsoleModel = (typeof CONSOLE_MODELS)[number]

/**
 * - `idle`: waiting for the user;
 * - `thinking`: the agent is working on the last message;
 * - `failed`: the agent could not be started or stopped unexpectedly (`problem` says why); the next
 *   message starts it again.
 */
export const CONSOLE_STATES = ['idle', 'thinking', 'failed'] as const
export type ConsoleState = (typeof CONSOLE_STATES)[number]

export const ConsoleSessionSchema = v.strictObject({
  id: v.string(),
  projectId: v.string(),
  /** The first words of the first message, for the list. */
  title: v.string(),
  model: v.picklist(CONSOLE_MODELS),
  createdAt: v.string(),
  updatedAt: v.string(),
  state: v.picklist(CONSOLE_STATES),
  problem: v.nullable(v.string()),
})
export type ConsoleSession = v.InferOutput<typeof ConsoleSessionSchema>

/**
 * Life of a proposed action:
 * - `proposed`: waiting for the user;
 * - `confirmed`: the user confirmed it; `commandId` is the command it became;
 * - `dismissed`: the user said no; nothing ran;
 * - `refused`: the server would not queue it (unknown action, bad parameters, observe-only, missing
 *   capability); `problem` says why. Nothing ran.
 */
export const PROPOSAL_STATES = ['proposed', 'confirmed', 'dismissed', 'refused'] as const
export type ProposalState = (typeof PROPOSAL_STATES)[number]

const base = { id: v.string(), seq: v.number(), at: v.string() }

/** One entry of a conversation; entries are append-only except a proposal's state. */
export const ConsoleMessageSchema = v.variant('kind', [
  v.strictObject({ ...base, kind: v.literal('user'), text: v.string(), author: ActorSchema }),
  v.strictObject({ ...base, kind: v.literal('assistant'), text: v.string() }),
  /** The agent read something from this interface (`read` tool): which page of data, and whether it worked. */
  v.strictObject({ ...base, kind: v.literal('read'), path: v.string(), ok: v.boolean(), note: v.nullable(v.string()) }),
  v.strictObject({
    ...base,
    kind: v.literal('proposal'),
    action: ActionNameSchema,
    params: v.record(v.string(), v.unknown()),
    /** The agent's reason, shown as the agent's text. */
    reason: v.string(),
    /** The catalogue's label and consequence: what will happen, in words. */
    label: v.string(),
    consequence: v.string(),
    /** The exact Ratchet command line it maps to (`ratchet …`), for the expanded card. */
    command: v.string(),
    state: v.picklist(PROPOSAL_STATES),
    /**
     * The revisions of the action's tasks and questions when the console proposed it (`task:<id>` → the
     * task's `updatedAt`, `question:<id>` → its status). Confirming sends them as the command's `seen`, so a
     * card confirmed after its target changed is refused as stale (NOW-3) instead of acting on something else.
     */
    seen: v.record(v.string(), v.string()),
    problem: v.nullable(v.string()),
    commandId: v.nullable(v.string()),
    decidedBy: v.nullable(ActorSchema),
    decidedAt: v.nullable(v.string()),
  }),
  /** Something about the console itself: started again, stopped, an error. */
  v.strictObject({ ...base, kind: v.literal('notice'), tone: v.picklist(['info', 'warn', 'bad']), text: v.string() }),
])
export type ConsoleMessage = v.InferOutput<typeof ConsoleMessageSchema>
export type ConsoleProposal = Extract<ConsoleMessage, { kind: 'proposal' }>

/** `GET …/console/sessions/:s` and the `console` topic's snapshot. */
export const ConsoleConversationSchema = v.strictObject({
  session: ConsoleSessionSchema,
  messages: v.array(ConsoleMessageSchema),
})
export type ConsoleConversation = v.InferOutput<typeof ConsoleConversationSchema>

/** `GET …/console/sessions`: newest first. */
export const ConsoleSessionsSchema = v.strictObject({ sessions: v.array(ConsoleSessionSchema) })

/** `POST …/console/sessions` and `POST …/console/sessions/:s/messages`. */
export const ConsoleSayRequestSchema = v.strictObject({
  text: v.pipe(v.string(), v.trim(), v.minLength(1, 'say something'), v.maxLength(8000)),
})

/** The `console` topic's `event` frames carry these: a session change or a message (new, or a proposal's new state). */
export const ConsoleEventSchema = v.variant('type', [
  v.strictObject({ type: v.literal('session'), session: ConsoleSessionSchema }),
  v.strictObject({ type: v.literal('message'), message: ConsoleMessageSchema }),
])
export type ConsoleEvent = v.InferOutput<typeof ConsoleEventSchema>
