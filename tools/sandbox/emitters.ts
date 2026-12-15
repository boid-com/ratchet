/**
 * Transcript writers for scripted agents. Each speaks one real format, in the shapes documented in
 * docs/research/03-agent-runtimes-and-transcripts.md §2:
 *
 * - `dsh-json`: what `dsh --json` prints (Ratchet's worker stream format for DSH);
 * - `claude-stream-json`: what `claude -p --output-format stream-json --verbose` prints;
 * - `codex-text`: what `codex exec` prints (final message on stdout, a human-readable log on stderr).
 *
 * A scripted run is a sequence of model steps; each step may carry reasoning, one tool call with its
 * result, and text.
 */
import type { AgentFormat } from './plan.ts'

export interface ToolUse {
  name: string
  input: Record<string, unknown>
  result: string
  isError?: boolean
}

export interface Step {
  reasoning?: string
  tool?: ToolUse
  text?: string
}

export interface TranscriptIo {
  out: (text: string) => void
  err: (text: string) => void
  /** Working directory of the run (reported in the session line or log header). */
  cwd: string
  /** The prompt the run received (the Codex log echoes it). */
  prompt: string
  /** A unique id; the session id of the run. */
  id: () => string
}

export interface Transcript {
  readonly sessionId: string
  start(): void
  step(step: Step): void
  /** End the run: `completed` false makes the stream say the run did not complete. */
  finish(completed: boolean, finalText: string): void
}

const line = (value: unknown): string => `${JSON.stringify(value)}\n`

function dshJson(io: TranscriptIo): Transcript {
  const sessionId = `session-${io.id()}`
  let stepNo = 0
  let call = 0
  return {
    sessionId,
    start() {
      io.out(line({ type: 'session', sessionId, cwd: io.cwd }))
      io.out(line({ type: 'status', phase: 'turn_start', turn: 1 }))
    },
    step(step) {
      stepNo += 1
      io.out(line({ type: 'status', phase: 'step_start', turn: 1, step: stepNo }))
      if (step.reasoning !== undefined) io.out(line({ type: 'thinking', text: step.reasoning }))
      if (step.text !== undefined) io.out(line({ type: 'text', text: step.text }))
      if (step.tool !== undefined) {
        call += 1
        const callId = `call_${String(call).padStart(4, '0')}${io.id().replaceAll('-', '').slice(0, 20)}`
        io.out(line({ type: 'tool_call', callId, tool: step.tool.name, input: step.tool.input }))
        io.out(
          line(
            step.tool.isError === true
              ? {
                  type: 'tool_result',
                  callId,
                  status: 'error',
                  result: step.tool.result,
                  error: { name: 'ToolError', code: 'TOOL_ERROR' },
                }
              : { type: 'tool_result', callId, status: 'completed', result: step.tool.result },
          ),
        )
      }
      const usage = { inputTokens: 900 + stepNo * 40, outputTokens: 60, totalTokens: 12_000 + stepNo * 100 }
      io.out(line({ type: 'status', phase: 'step_end', turn: 1, step: stepNo, usage }))
    },
    finish(completed, finalText) {
      const reason = { kind: completed ? 'completed' : 'error' }
      io.out(line({ type: 'status', phase: 'turn_end', turn: 1, reason }))
      io.out(line({ type: 'final', sessionId, reason, text: finalText }))
    },
  }
}

function claudeStreamJson(io: TranscriptIo): Transcript {
  const sessionId = io.id()
  const model = 'claude-scripted'
  let turns = 0
  let call = 0
  const usage = { input_tokens: 3, cache_creation_input_tokens: 400, cache_read_input_tokens: 9000, output_tokens: 80 }
  const assistant = (content: unknown[]) =>
    io.out(
      line({
        type: 'assistant',
        message: { id: `msg_${io.id()}`, type: 'message', role: 'assistant', model, content, usage },
        parent_tool_use_id: null,
        session_id: sessionId,
      }),
    )
  return {
    sessionId,
    start() {
      io.out(
        line({
          type: 'system',
          subtype: 'init',
          cwd: io.cwd,
          session_id: sessionId,
          model,
          tools: ['Bash', 'Read', 'Write', 'Edit'],
          permissionMode: 'acceptEdits',
        }),
      )
    },
    step(step) {
      turns += 1
      const content: unknown[] = []
      if (step.reasoning !== undefined) content.push({ type: 'thinking', thinking: step.reasoning, signature: '' })
      if (step.text !== undefined) content.push({ type: 'text', text: step.text })
      if (content.length > 0) assistant(content)
      if (step.tool !== undefined) {
        call += 1
        const id = `toolu_scripted_${String(call).padStart(4, '0')}`
        assistant([{ type: 'tool_use', id, name: step.tool.name, input: step.tool.input }])
        io.out(
          line({
            type: 'user',
            message: {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: id,
                  content: step.tool.result,
                  is_error: step.tool.isError === true,
                },
              ],
            },
            parent_tool_use_id: null,
            session_id: sessionId,
          }),
        )
      }
    },
    finish(completed, finalText) {
      if (finalText !== '') assistant([{ type: 'text', text: finalText }])
      io.out(
        line({
          type: 'result',
          subtype: completed ? 'success' : 'error_during_execution',
          is_error: !completed,
          duration_ms: 1000 + turns * 100,
          num_turns: turns,
          result: finalText,
          session_id: sessionId,
          total_cost_usd: 0.0005 * Math.max(1, turns),
          usage: { input_tokens: 3 * turns, cache_read_input_tokens: 9000 * turns, output_tokens: 80 * turns },
        }),
      )
    },
  }
}

function codexText(io: TranscriptIo): Transcript {
  const sessionId = io.id()
  let tokens = 0
  return {
    sessionId,
    start() {
      io.err(
        [
          'OpenAI Codex v0.164.0 (scripted)',
          '--------',
          `workdir: ${io.cwd}`,
          'model: codex-scripted',
          'provider: openai',
          'approval: never',
          'sandbox: workspace-write [workdir, /tmp, $TMPDIR]',
          'reasoning effort: low',
          'reasoning summaries: none',
          `session id: ${sessionId}`,
          '--------',
          'user',
          io.prompt,
          '',
        ].join('\n'),
      )
    },
    step(step) {
      tokens += 1500
      const said = step.text ?? step.reasoning
      if (said !== undefined) io.err(`\ncodex\n${said}\n`)
      if (step.tool !== undefined) {
        const command = typeof step.tool.input.command === 'string' ? step.tool.input.command : step.tool.name
        const result = step.tool.isError === true ? ' exited 1 in 12ms:' : ' succeeded in 4ms:'
        io.err(`\nexec\n/bin/bash -lc '${command}' in ${io.cwd}\n${result}\n${step.tool.result}\n`)
      }
    },
    finish(_completed, finalText) {
      io.err(`\ncodex\n${finalText}\ntokens used\n${tokens.toLocaleString('en-US')}\n`)
      io.out(`${finalText}\n`)
    },
  }
}

/** A transcript writer for one scripted run. */
export function createTranscript(format: AgentFormat, io: TranscriptIo): Transcript {
  if (format === 'dsh-json') return dshJson(io)
  if (format === 'claude-stream-json') return claudeStreamJson(io)
  return codexText(io)
}

/** Ratchet's runner `format` for a scripted agent format. */
export function ratchetFormat(format: AgentFormat): 'dsh-json' | 'claude-stream-json' | 'text' {
  return format === 'codex-text' ? 'text' : format
}
