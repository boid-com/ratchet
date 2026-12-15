import { zstdCompressSync } from 'node:zlib'
import { AgentEventSchema } from '@ratchet-ui/shared'
import * as v from 'valibot'
import { describe, expect, it } from 'vitest'
import { createTranscript } from '../../../../tools/sandbox/emitters.ts'
import type { AgentFormat } from '../../../../tools/sandbox/plan.ts'
import { redactText } from '../../src/redact.ts'
import type { FileSourceKind } from '../../src/runs/parsers/index.ts'
import { context, parseInChunks, parseWhole, random } from './helpers.ts'

const bytes = (text: string) => new TextEncoder().encode(text)
const line = (record: unknown) => JSON.stringify(record) + '\n'

/** Emit scripted data through the same adapters as the demo, without a provider or a saved user session. */
function stream(format: AgentFormat) {
  let n = 0
  let stdout = ''
  let stderr = ''
  const writer = createTranscript(format, {
    cwd: '/example/shop',
    prompt: 'Count the items in the basket.',
    id: () => 'example-' + String(++n),
    out: (text) => {
      stdout += text
    },
    err: (text) => {
      stderr += text
    },
  })
  writer.start()
  writer.step({ text: 'Counting 📚', tool: { name: 'bash', input: { command: 'echo three' }, result: 'three' } })
  writer.step({ text: 'There are three.' })
  writer.finish(true, 'Finished the check.')
  return bytes(format === 'codex-text' ? stderr : stdout)
}

const frames = (...events: object[]) => Buffer.concat(events.map((event) => zstdCompressSync(bytes(line(event)))))
const session = frames(
  { type: 'session', id: 'session-example', cwd: '/example/shop', version: 4, createdAt: 1000 },
  { type: 'turn/start', seq: 0, time: 1001, data: { turn: 1 } },
  { type: 'step/start', seq: 1, time: 1002, data: { turn: 1, step: 1 } },
  {
    type: 'user/message',
    seq: 2,
    time: 1003,
    data: { role: 'user', content: [{ type: 'text', text: 'Check counts.' }] },
  },
  { type: 'turn/end', seq: 3, time: 1004, data: { turn: 1, reason: 'completed' } },
)
const transcript = [
  { type: 'user', message: { role: 'user', content: 'Check totals.' } },
  { type: 'assistant', message: { id: 'assistant-1', content: [{ type: 'text', text: 'Counted three items.' }] } },
]
const examples: Array<[FileSourceKind, Uint8Array]> = [
  ['dsh-session', session],
  ['dsh-json', stream('dsh-json')],
  ['codex-exec-text', stream('codex-text')],
  ['claude-stream', stream('claude-stream-json')],
  ['claude-jsonl', bytes(transcript.map(line).join(''))],
  ['plain-text', bytes('Counting 📚\nThe basket contains café mugs and notebooks.\n')],
]

describe('portable worker transcript readers', () => {
  for (const [kind, input] of examples) {
    it(kind + ' preserves records and stable IDs across arbitrary read boundaries', () => {
      const whole = parseWhole(kind, input).events
      expect(whole.length).toBeGreaterThan(1)
      const ids = whole.map((event) => event.id)
      expect(new Set(ids).size).toBe(ids.length)
      for (const event of whole) expect(v.safeParse(AgentEventSchema, event).success).toBe(true)
      const next = random(1024)
      for (const max of [3, 17, 200, 4096]) {
        const sizes = Array.from({ length: 64 }, () => 1 + Math.floor(next() * max))
        expect(parseInChunks(kind, input, sizes)).toEqual(whole)
      }
    })
    it(kind + ' handles a truncated record and malformed text without losing the wire schema', () => {
      const next = random(13)
      for (let n = 0; n < 20; n++) {
        const chunk = new Uint8Array(input.slice(0, 1 + Math.floor(next() * input.length)))
        chunk[Math.floor(next() * chunk.length)] = 255
        for (const event of parseWhole(kind, chunk).events) {
          expect(v.safeParse(AgentEventSchema, event).success).toBe(true)
        }
      }
    })
  }

  it('marks an unfinished worker call as lost when the next step starts', () => {
    const payload = [
      { type: 'status', phase: 'step_start', turn: 1, step: 1 },
      { type: 'tool_call', callId: 'example', tool: 'bash', input: { command: 'echo checking' } },
      { type: 'status', phase: 'step_start', turn: 1, step: 2 },
    ]
    const result = parseWhole('dsh-json', bytes(payload.map(line).join('')))
    expect(result.events.filter((event) => event.kind === 'tool.result')).toEqual([
      expect.objectContaining({ callId: 'example', lost: true, step: 1 }),
    ])
  })

  it('masks a planted credential in an otherwise useful worker message', () => {
    const secret = 'test-only-' + '7'.repeat(18)
    const payload = line({ type: 'text', text: 'Checking totals. PASSWORD=' + secret })
    const result = parseWhole('dsh-json', bytes(payload), context('worker', redactText))
    expect(JSON.stringify(result.events)).toContain('Checking totals.')
    expect(JSON.stringify(result.events)).not.toContain(secret)
  })
})
