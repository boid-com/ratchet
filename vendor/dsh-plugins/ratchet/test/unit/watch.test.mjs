// ratchet watch (section 11): a worker's live stream rendered one line per event.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appendFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFrom, renderEvent, renderStream, workerLines } from '../../src/watch.mjs'

test('11 watch renders dsh-json: tool calls with their command or path, failed results, messages; thinking only on request', () => {
  const stream = [
    { type: 'session', sessionId: 's' },
    { type: 'thinking', text: 'I will read the spec.' },
    { type: 'tool_call', callId: '1', tool: 'read', input: { file_path: 'tests/a.spec.ts' } },
    { type: 'tool_result', callId: '1', status: 'completed', result: 'ok' },
    { type: 'tool_call', callId: '2', tool: 'bash', input: { command: 'npm run build\n  && echo done', description: 'build' } },
    { type: 'tool_result', callId: '2', status: 'error', error: { reason: 'exit 1' } },
    { type: 'text', text: 'The build fails.' },
  ].map((event) => JSON.stringify(event)).join('\n') + '\n{"type":"text","text":"partial'
  const { lines, toolCalls } = renderStream(stream)
  assert.deepEqual(lines, ['→ read: tests/a.spec.ts', '→ bash: npm run build && echo done', '  ✗ exit 1', 'says: The build fails.'])
  assert.equal(toolCalls, 2)
  assert.ok(renderStream(stream, { thinking: true }).lines.includes('thinks: I will read the spec.'))
})

test('11 watch renders claude-stream-json and clips long lines', () => {
  assert.deepEqual(renderEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }, { type: 'text', text: 'Looking.' }] } }), ['→ Bash: ls', 'says: Looking.'])
  assert.deepEqual(renderEvent({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'no such file' }] } }), ['  ✗ no such file'])
  assert.ok(renderEvent({ type: 'text', text: 'x'.repeat(500) })[0].length <= 230)
})

test('stream tails omit partial events, retain exact boundaries and refuse symbolic links', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-watch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'worker.out')
  const link = join(dir, 'link')
  const first = 'first line\n'
  const last = 'next line\n'
  writeFileSync(file, first + last)
  assert.deepEqual(workerLines(file, -last.length), { text: last, next: first.length + last.length, partial: true })
  assert.equal(workerLines(file, -last.length + 1).text, '')
  assert.equal(workerLines(file, -100).partial, false)
  symlinkSync(file, link)
  assert.equal(workerLines(link, -100), null)
  assert.deepEqual(readFrom(link, 7), { text: '', next: 7 })
})

test('the cursor counts raw bytes and retries split UTF-8 only after the line completes', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-watch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'worker.out')
  const line = Buffer.from('✅\n')
  writeFileSync(file, Buffer.from([0xff, 10, line[0]]))
  const start = readFrom(file, 0)
  assert.equal(start.next, 2)
  assert.deepEqual(readFrom(file, start.next), { text: '', next: 2 })
  appendFileSync(file, line.subarray(1))
  assert.deepEqual(readFrom(file, start.next), { text: '✅\n', next: 2 + line.length })
})
