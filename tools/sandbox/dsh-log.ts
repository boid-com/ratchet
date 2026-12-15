/**
 * A DSH-style session log (`$DSH_HOME/sessions/--<slug>--/<session-id>/session.v4.jsonl.zstd`), written
 * live by scripted `dsh-json` agents so readers and tailers of DSH logs can be tested on sandboxes
 * (research 03 §2.1). Frame 0 holds the header line; every later frame is one batch of whole event
 * lines, appended as the run goes, like DSH's 200 ms batches.
 *
 * The events carry the fields a reader needs (`type`, dense `seq`, `time`, `data`); request headers,
 * skill catalogues and streaming chunks of the real format are left out.
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { compressFrame } from '../fixtures/zstd.ts'
import type { Step, Transcript } from './emitters.ts'

/** DSH's directory name for a working directory: runs of `/`, `\`, `:` become `-`; others become `~HEX4`. */
export function dshProjectKey(cwd: string): string {
  let out = ''
  for (const ch of cwd.replace(/[/\\:]+/g, '/')) {
    if (ch === '/') out += '-'
    else if (/[A-Za-z0-9._-]/.test(ch)) out += ch
    else out += `~${ch.codePointAt(0)?.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out.replace(/^-+/, '').slice(0, 251)
}

/** Where a session's log lives. */
export function dshSessionFile(sessionsRoot: string, cwd: string, sessionId: string): string {
  return join(sessionsRoot, `--${dshProjectKey(cwd)}--`, sessionId, 'session.v4.jsonl.zstd')
}

export interface DshLogOptions {
  sessionsRoot: string
  sessionId: string
  cwd: string
  prompt: string
  model?: string
  now?: () => number
  id: () => string
}

/** A transcript sink that writes a DSH session log, one frame per step. */
export function createDshSessionLog(options: DshLogOptions): Transcript {
  const now = options.now ?? Date.now
  const file = dshSessionFile(options.sessionsRoot, options.cwd, options.sessionId)
  let seq = 0
  let stepNo = 0
  let call = 0
  const event = (type: string, data: Record<string, unknown>) => ({ type, seq: seq++, time: now(), data })
  const frame = (events: object[]) =>
    appendFileSync(file, compressFrame(events.map((e) => `${JSON.stringify(e)}\n`).join('')))
  const model = options.model ?? 'scripted-model'
  const source = { kind: 'model', provider: 'scripted', model }
  return {
    sessionId: options.sessionId,
    start() {
      mkdirSync(join(file, '..'), { recursive: true })
      writeFileSync(file, '')
      frame([
        {
          type: 'session',
          version: 4,
          id: options.sessionId,
          createdAt: now(),
          cwd: options.cwd,
          isSeeded: false,
          delegationDepth: 0,
        },
      ])
      frame([
        event('permission/preset', { preset: 'workspace-write' }),
        event('approval/policy', { policy: 'never' }),
        event('turn/start', { turn: 1 }),
        event('user/message', {
          role: 'user',
          content: [{ type: 'text', text: options.prompt }],
          source: { kind: 'user' },
          id: options.id(),
        }),
        event('request/context', { provider: 'scripted', model, contextWindow: 262144 }),
      ])
    },
    step(step: Step) {
      stepNo += 1
      const content: Array<Record<string, unknown>> = []
      if (step.reasoning !== undefined) content.push({ type: 'reasoning', text: step.reasoning })
      if (step.text !== undefined) content.push({ type: 'text', text: step.text })
      const callId =
        step.tool === undefined ? null : `call_${String(++call).padStart(4, '0')}${options.id().slice(0, 8)}`
      if (step.tool !== undefined && callId !== null) {
        content.push({
          type: 'tool-call',
          id: callId,
          name: step.tool.name,
          arguments: JSON.stringify(step.tool.input),
        })
      }
      const events: object[] = [
        event('step/start', { turn: 1, step: stepNo }),
        event('assistant/message', {
          turn: 1,
          step: stepNo,
          message: { role: 'assistant', content, source, id: options.id() },
          usage: {
            inputTokens: 900 + stepNo * 40,
            outputTokens: 60,
            totalTokens: 12_000 + stepNo * 100,
            cacheReadTokens: 11_000,
          },
        }),
      ]
      if (step.tool !== undefined && callId !== null) {
        events.push(
          event('tool/call', {
            turn: 1,
            step: stepNo,
            callId,
            name: step.tool.name,
            arguments: JSON.stringify(step.tool.input),
          }),
          event('tool/result', {
            turn: 1,
            step: stepNo,
            message: {
              role: 'tool',
              toolCallId: callId,
              content: [{ type: 'text', text: step.tool.result }],
              isError: step.tool.isError === true,
              source: { kind: 'tool' },
              id: options.id(),
            },
          }),
        )
      }
      events.push(event('step/end', { turn: 1, step: stepNo }))
      frame(events)
    },
    finish(completed) {
      frame([event('turn/end', { turn: 1, reason: { kind: completed ? 'completed' : 'error' } })])
    },
  }
}

/** Both transcripts get every call; the first one's session id is the run's. */
export function teeTranscripts(primary: Transcript, secondary: Transcript): Transcript {
  return {
    sessionId: primary.sessionId,
    start() {
      primary.start()
      secondary.start()
    },
    step(step) {
      primary.step(step)
      secondary.step(step)
    },
    finish(completed, finalText) {
      primary.finish(completed, finalText)
      secondary.finish(completed, finalText)
    },
  }
}
