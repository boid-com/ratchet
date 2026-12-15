import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createTranscript, ratchetFormat, type Step } from '../emitters.ts'
import type { AgentFormat } from '../plan.ts'
import { REPO_ROOT } from '../ratchet.ts'

interface Parser {
  line(text: string): Array<{ type: string; [k: string]: unknown }>
  end(): unknown[]
  summary(): {
    completed: boolean
    finalText: string
    toolCalls: number
    malformedLines: number
    usage: { usd?: number }
  }
}

/** Ratchet's own stream parser (vendored), so the scripted formats are checked against what Ratchet reads. */
async function ratchetParser(format: string): Promise<Parser> {
  const module = (await import(join(REPO_ROOT, 'vendor/dsh-plugins/ratchet/src/runners.mjs'))) as {
    createStreamParser: (f: string) => Parser
  }
  return module.createStreamParser(format)
}

const STEPS: Step[] = [
  { reasoning: 'Look first.', tool: { name: 'bash', input: { command: 'ls' }, result: 'src' } },
  { tool: { name: 'write', input: { file_path: 'src/add.mjs' }, result: 'wrote', isError: true } },
  { text: 'Done with the edit.' },
]

function run(format: AgentFormat, completed = true) {
  let out = ''
  let err = ''
  let n = 0
  const t = createTranscript(format, {
    out: (s) => {
      out += s
    },
    err: (s) => {
      err += s
    },
    cwd: '/scratch/T1.a1.worker.0123456789ab',
    prompt: 'the brief',
    id: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
  })
  t.start()
  for (const step of STEPS) t.step(step)
  t.finish(completed, 'All done.')
  return { out, err, sessionId: t.sessionId }
}

describe('scripted transcript formats', () => {
  for (const format of ['dsh-json', 'claude-stream-json'] as const) {
    it(`${format}: Ratchet parses every line, counts the tool calls and sees the completion`, async () => {
      const { out } = run(format)
      const parser = await ratchetParser(ratchetFormat(format))
      const events = out
        .trimEnd()
        .split('\n')
        .flatMap((l) => parser.line(l))
      parser.end()
      const summary = parser.summary()
      expect(summary.malformedLines).toBe(0)
      expect(summary.toolCalls).toBe(2)
      expect(summary.completed).toBe(true)
      expect(summary.finalText).toBe('All done.')
      expect(events.filter((e) => e.type === 'tool_result').map((e) => e.isError)).toEqual([false, true])
    })

    it(`${format}: a run that did not complete says so`, async () => {
      const { out } = run(format, false)
      const parser = await ratchetParser(ratchetFormat(format))
      for (const l of out.trimEnd().split('\n')) parser.line(l)
      expect(parser.summary().completed).toBe(false)
    })
  }

  it('dsh-json announces the session id and working directory on its first line', () => {
    const { out, sessionId } = run('dsh-json')
    expect(JSON.parse(out.split('\n')[0] ?? '')).toEqual({
      type: 'session',
      sessionId,
      cwd: '/scratch/T1.a1.worker.0123456789ab',
    })
    expect(sessionId).toMatch(/^session-[0-9a-f-]{36}$/)
  })

  it('claude-stream-json reports a cost Ratchet can charge', async () => {
    const parser = await ratchetParser('claude-stream-json')
    for (const l of run('claude-stream-json').out.trimEnd().split('\n')) parser.line(l)
    expect(parser.summary().usage.usd).toBeGreaterThan(0)
  })

  it('codex-text writes the Codex log grammar on stderr and only the final message on stdout', () => {
    const { out, err, sessionId } = run('codex-text')
    expect(out).toBe('All done.\n')
    const lines = err.split('\n')
    expect(lines[0]).toMatch(/^OpenAI Codex v/)
    expect(lines).toContain('workdir: /scratch/T1.a1.worker.0123456789ab')
    expect(lines).toContain(`session id: ${sessionId}`)
    expect(lines.filter((l) => l === 'exec')).toHaveLength(2)
    expect(lines.filter((l) => l === 'codex').length).toBeGreaterThanOrEqual(2)
    expect(lines).toContain(' exited 1 in 12ms:')
    expect(lines.at(-3)).toBe('tokens used')
  })
})
