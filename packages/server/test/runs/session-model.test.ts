import { zstdCompressSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { sessionModel } from '../../src/runs/facts.ts'
import { frameBytes, frames } from '../../src/runs/parsers/zstd-frames.ts'

// A7 on a long-running project: finding each run's model decoded and split every frame of a 128 KB prefix of all
// 164 session logs at once, and held over 600 MB. It now stops at the first request and reads its bytes.

const frame = (lines: readonly unknown[]) =>
  zstdCompressSync(Buffer.from(`${lines.map((line) => JSON.stringify(line)).join('\n')}\n`))
const log = (...parts: Buffer[]) => Buffer.concat(parts)
const filler = (n: number) => Array.from({ length: n }, (_, i) => ({ type: 'event', i, text: 'x'.repeat(200) }))

describe('the model of a DSH session', () => {
  it('is read from the first request, in whichever frame it comes', () => {
    const bytes = log(
      frame([{ type: 'session', sessionId: 's', cwd: '/w' }]),
      frame(filler(50)),
      frame([...filler(3), { type: 'request/context', data: { model: 'gpt-5.5-local', messages: filler(20) } }]),
      frame([{ type: 'request/context', data: { model: 'a-later-model' } }]),
    )
    expect(sessionModel(bytes)).toBe('gpt-5.5-local')
  })

  it('is found when the request names it far into its line, and is null without a request', () => {
    const late = { type: 'request/context', data: { messages: filler(30), model: 'deep-model' } }
    expect(sessionModel(log(frame([late])))).toBe('deep-model')
    expect(sessionModel(log(frame(filler(5))))).toBeNull()
    expect(sessionModel(null)).toBeNull()
  })

  it('stops at the frame that holds it: a torn tail after it does not matter, one before it hides it', () => {
    const request = frame([{ type: 'request/context', data: { model: 'm1' } }])
    const torn = frame(filler(5)).subarray(0, 20)
    expect(sessionModel(log(request, torn))).toBe('m1')
    expect(sessionModel(log(torn))).toBeNull()
  })

  it('reads frames one at a time, as bytes or as text alike', () => {
    const bytes = log(frame([{ a: 1 }]), frame([{ b: 2 }]))
    const asBytes = [...frameBytes(bytes)].map((item) =>
      item.kind === 'frame' ? item.data.toString('utf8') : item.kind,
    )
    const asText = [...frames(bytes)].map((item) => (item.kind === 'frame' ? item.text : item.kind))
    expect(asBytes).toEqual(asText)
    expect(asText).toEqual(['{"a":1}\n', '{"b":2}\n'])
    // Stopping early decodes no more than it took.
    const first = frames(bytes).next()
    expect(first.value).toMatchObject({ kind: 'frame', text: '{"a":1}\n' })
  })
})
