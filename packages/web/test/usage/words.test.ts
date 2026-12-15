import type { AgentRun } from '@ratchet-ui/shared'
import { rollUpUsage } from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import { dayWords, figureWords, localDay } from '../../src/lib/usage/words.ts'

const run = (usage: Partial<AgentRun['usage']>) =>
  ({
    role: 'worker',
    taskId: 'T1',
    startedAt: '2026-11-19T01:00:00Z',
    endedAt: null,
    usage: {
      inputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      totalTokens: null,
      usd: null,
      toolCalls: null,
      toolErrors: null,
      usdEstimated: false,
      ...usage,
    },
  }) as AgentRun

describe('usage in words (C8)', () => {
  it('a figure no run reported says so; a partial sum says how many runs it covers', () => {
    const { total } = rollUpUsage([
      run({ outputTokens: 1234 }),
      run({}),
      run({ outputTokens: 66, usd: 0.5, usdEstimated: true }),
    ])
    expect(figureWords(total, 'outputTokens')).toEqual({ text: '1,300', coverage: '2 of 3 runs', reported: true })
    expect(figureWords(total, 'toolCalls')).toEqual({ text: 'not reported', coverage: null, reported: false })
    expect(figureWords(total, 'usd')).toEqual({ text: '$0.50 (estimated)', coverage: '1 of 3 runs', reported: true })
  })

  it('days are the viewer’s own and read as words', () => {
    expect(localDay('2026-11-19T01:00:00Z')).toMatch(/^2026-11-19$|^2026-11-18$/)
    expect(dayWords('2026-11-19')).toContain('19 Nov')
    expect(dayWords('no time recorded')).toBe('no time recorded')
  })
})
