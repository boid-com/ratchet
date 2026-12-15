/**
 * One operator-console agent: Claude Code headless (`claude -p`, stream-json in and out) with no built-in
 * tool at all — no shell, no file reading or writing, no web — and only this server's two MCP tools
 * (ARCHITECTURE §13; WP G3.1). The launch arguments are the guarantee, and a test asserts them.
 *
 * The process lives across turns: each user message is one line on its stdin. It is stopped when the
 * session is idle for a while or the server stops, and started again with `--resume` and the same session
 * id when the next message comes.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { ConsoleModel } from '@ratchet-ui/shared'
import { childEnvironment } from '../child-environment.ts'
import { CONSOLE_TOOLS, SERVER_NAME } from './mcp.ts'

export interface AgentLaunch {
  /** The `claude` executable (tests pass a scripted one). */
  claude: string
  model: ConsoleModel
  /** The session's private working directory under the data directory. */
  cwd: string
  /** Claude Code's session id: given at the first start, resumed afterwards. */
  sessionId: string
  resume: boolean
  /** The console's MCP endpoint for this session (loopback, with the session's secret in the path). */
  mcpUrl: string
  systemPrompt: string
}

/** The command line, after the executable. Every restriction of the console is here. */
export function claudeArgs(launch: AgentLaunch): string[] {
  return [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--model',
    launch.model,
    // No built-in tool: no Bash, no Read/Edit/Write, no web, no sub-agents.
    '--tools',
    '',
    // Only this server's MCP tools; none of the user's MCP servers.
    '--mcp-config',
    JSON.stringify({ mcpServers: { [SERVER_NAME]: { type: 'http', url: launch.mcpUrl } } }),
    '--strict-mcp-config',
    '--allowedTools',
    CONSOLE_TOOLS.join(','),
    // Anything else is refused without asking anyone.
    '--permission-mode',
    'dontAsk',
    '--disable-slash-commands',
    // Settings of the private directory only (there are none): no user hooks or permissions apply.
    '--setting-sources',
    'project',
    '--system-prompt',
    launch.systemPrompt,
    ...(launch.resume ? ['--resume', launch.sessionId] : ['--session-id', launch.sessionId]),
  ]
}

/** The environment of the agent: the server's, without the marker of an enclosing Claude Code session. */
export function agentEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env }
  delete out.CLAUDECODE
  delete out.CLAUDE_CODE_ENTRYPOINT
  return out
}

export type AgentOutput =
  | { type: 'started'; sessionId: string | null }
  | { type: 'text'; text: string }
  | { type: 'turn-end'; isError: boolean; text: string | null }
  | { type: 'exit'; code: number | null; signal: string | null; stderr: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** The console-relevant meaning of one stream-json line (null for anything else). */
export function readStreamLine(line: string): AgentOutput[] {
  let record: unknown
  try {
    record = JSON.parse(line)
  } catch {
    return []
  }
  if (!isRecord(record)) return []
  if (record.type === 'system' && record.subtype === 'init')
    return [{ type: 'started', sessionId: typeof record.session_id === 'string' ? record.session_id : null }]
  if (record.type === 'assistant' && isRecord(record.message) && Array.isArray(record.message.content)) {
    return record.message.content
      .filter((block): block is { type: 'text'; text: string } => isRecord(block) && block.type === 'text')
      .map((block) => ({ type: 'text' as const, text: String(block.text) }))
      .filter((output) => output.text.trim() !== '')
  }
  if (record.type === 'result') {
    return [
      {
        type: 'turn-end',
        isError: record.is_error === true,
        text: typeof record.result === 'string' ? record.result : null,
      },
    ]
  }
  return []
}

/** The stream-json line that gives the agent one user message. */
export function userLine(text: string): string {
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })}\n`
}

export class ConsoleAgent {
  readonly #child: ChildProcess
  #stderr = ''
  #exited = false

  constructor(
    launch: AgentLaunch,
    onOutput: (output: AgentOutput) => void,
    env: NodeJS.ProcessEnv = childEnvironment(),
  ) {
    this.#child = spawn(launch.claude, claudeArgs(launch), {
      cwd: launch.cwd,
      env: agentEnv(env),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const lines = createInterface({ input: this.#child.stdout as NodeJS.ReadableStream })
    lines.on('line', (line) => {
      for (const output of readStreamLine(line)) onOutput(output)
    })
    this.#child.stderr?.on('data', (chunk: Buffer) => {
      this.#stderr = (this.#stderr + chunk.toString('utf8')).slice(-4000)
    })
    this.#child.stdin?.on('error', () => {})
    this.#child.on('error', (error) => {
      this.#stderr += `\n${error.message}`
    })
    this.#child.on('close', (code, signal) => {
      this.#exited = true
      onOutput({ type: 'exit', code, signal, stderr: this.#stderr.trim() })
    })
  }

  get alive(): boolean {
    return !this.#exited
  }

  say(text: string): void {
    this.#child.stdin?.write(userLine(text))
  }

  /** Stop the process; resolves when it has exited. */
  stop(): Promise<void> {
    if (this.#exited) return Promise.resolve()
    return new Promise((resolve) => {
      this.#child.once('close', () => resolve())
      this.#child.stdin?.end()
      this.#child.kill('SIGTERM')
      setTimeout(() => {
        if (!this.#exited) this.#child.kill('SIGKILL')
      }, 3000).unref()
    })
  }
}
