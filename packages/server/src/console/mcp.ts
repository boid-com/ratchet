/**
 * The operator console's tool server (ARCHITECTURE §13): the Model Context Protocol over HTTP with JSON
 * answers ("streamable HTTP" without streams), exactly two tools, nothing else. Pure: a JSON-RPC message in,
 * the answer out; the caller provides the tools' handlers.
 *
 * - `read`: GET one of this interface's read routes for this project and return its JSON.
 * - `propose_action`: put an action from the catalogue in front of the user as a card. Nothing runs
 *   unless the user confirms it.
 */

export const MCP_PROTOCOL_VERSION = '2025-06-18'
export const SERVER_NAME = 'ratchet'

/** The tool names as Claude Code sees them (`mcp__<server>__<tool>`). */
export const CONSOLE_TOOLS = [`mcp__${SERVER_NAME}__read`, `mcp__${SERVER_NAME}__propose_action`] as const

export interface ToolHandlers {
  read(input: { path: string }): Promise<ToolAnswer>
  propose(input: { action: string; params: Record<string, unknown>; reason: string }): Promise<ToolAnswer>
}

export interface ToolAnswer {
  text: string
  isError: boolean
}

const TOOL_DEFINITIONS = [
  {
    name: 'read',
    description:
      'Read what the Ratchet UI shows about this project, as JSON. `path` is relative to the project, for ' +
      'example "" (the project now: run state, tasks, questions, what is running), "/tasks/T0022", ' +
      '"/journal?after=3000&limit=100", "/runs", "/runs/<run id>/events?limit=50", "/directives", ' +
      '"/settings", "/actions", "/commands", "/timeline", "/summary?from=<ISO>&to=<ISO>", "/series". Read-only.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Path under the project, starting with "/" or empty.' } },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'propose_action',
    description:
      'Propose one action from the catalogue (see "/actions") to the user. It appears as a card with what ' +
      'will happen; it runs only if the user confirms it. Never say an action was done because you proposed it.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'The action name, for example "run.pause" or "task.retry".' },
        params: {
          type: 'object',
          description: 'The action’s parameters, as "/actions" and the catalogue define them.',
        },
        reason: { type: 'string', description: 'Why, in one or two plain sentences for the user.' },
      },
      required: ['action', 'params', 'reason'],
      additionalProperties: false,
    },
  },
]

type Json = Record<string, unknown>

const reply = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result })
const failure = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })

/**
 * Answer one JSON-RPC message, or null for a notification (which gets no answer). Unknown methods are
 * refused; only the two tools exist.
 */
export async function answerMcp(message: unknown, tools: ToolHandlers): Promise<Json | null> {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    return failure(null, -32600, 'invalid request')
  }
  const { id, method, params } = message as { id?: unknown; method?: unknown; params?: unknown }
  if (id === undefined) return null
  const input = (params ?? {}) as Json
  switch (method) {
    case 'initialize':
      return reply(id, {
        protocolVersion: typeof input.protocolVersion === 'string' ? input.protocolVersion : MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: '1' },
        instructions: 'Read what the Ratchet UI shows; propose actions for the user to confirm.',
      })
    case 'ping':
      return reply(id, {})
    case 'tools/list':
      return reply(id, { tools: TOOL_DEFINITIONS })
    case 'tools/call': {
      const args = (input.arguments ?? {}) as Json
      let answer: ToolAnswer
      if (input.name === 'read') {
        answer = await tools.read({ path: typeof args.path === 'string' ? args.path : '' })
      } else if (input.name === 'propose_action') {
        answer = await tools.propose({
          action: typeof args.action === 'string' ? args.action : '',
          params: args.params !== null && typeof args.params === 'object' ? (args.params as Json) : {},
          reason: typeof args.reason === 'string' ? args.reason : '',
        })
      } else {
        return failure(id, -32602, `no tool ${String(input.name)}`)
      }
      return reply(id, { content: [{ type: 'text', text: answer.text }], isError: answer.isError })
    }
    default:
      return failure(id, -32601, `method not found: ${String(method)}`)
  }
}
