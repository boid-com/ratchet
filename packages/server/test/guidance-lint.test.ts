/**
 * WP D6.1: the server-side check of guidance (ARCHITECTURE §9.5, TESTING §4.7). Every trespass pattern,
 * the task's held-out files and reviewer checks are refused with the place they occur; a passage repeated
 * from the reviewer's findings is warned about.
 */
import { GUIDANCE_MAX_CHARS } from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import { type LintFacts, lintGuidance, QUOTE_MIN_CHARS } from '../src/guidance/lint.ts'

const FACTS: LintFacts = {
  repo: '/home/me/projects/game',
  stateDir: '/home/me/projects/game/.ratchet',
  heldout: ['jump/test_jump_height.py', 'a.js'],
  reviewerChecks: [{ id: 'V1', cmd: 'python -m pytest jump/test_jump_height.py -k apex' }],
  reviewerOutputs: [
    'The jump reaches its apex two frames late when the run button is held, and the landing animation never plays on slopes.',
  ],
}

const marked = (text: string, lint: ReturnType<typeof lintGuidance>) =>
  lint.spans.map((span) => [span.level, text.slice(span.start, span.end)])

describe('guidance check (WP D6.1)', () => {
  it('accepts plain advice', () => {
    expect(lintGuidance('Use the existing physics helper; keep the change small.', FACTS)).toEqual({
      refused: [],
      warnings: [],
      spans: [],
    })
  })

  it('refuses each of Ratchet’s trespass patterns, in any case, and marks where it is', () => {
    const cases: [string, string, RegExp][] = [
      ['Look at /home/me/projects/game/src/player.gd first.', '/home/me/projects/game', /project repository/],
      ['Read /HOME/ME/PROJECTS/GAME/.RATCHET/config.json.', '/HOME/ME/PROJECTS/GAME/.RATCHET', /state directory/],
      ['The notes are under ../.ratchet somewhere.', '/.ratchet', /\/\.ratchet/],
      ['Do not peek at HeldOut tests.', 'HeldOut', /heldout/],
    ]
    for (const [text, place, reason] of cases) {
      const lint = lintGuidance(text, FACTS)
      expect(
        lint.refused.some((r) => reason.test(r)),
        text,
      ).toBe(true)
      expect(marked(text, lint), text).toContainEqual(['refused', place])
    }
  })

  it('refuses the real path of a project reached through a symlink, as Ratchet’s monitor matches it', () => {
    const facts = { ...FACTS, spellings: { repo: ['/data/real/game'], stateDir: ['/data/real/game/.ratchet'] } }
    const text = 'The level files are in /data/real/game/levels.'
    expect(marked(text, lintGuidance(text, facts))).toEqual([['refused', '/data/real/game']])
    expect(lintGuidance(text, FACTS).refused).toEqual([])
  })

  it('refuses a held-out file of the task by its path or a distinctive name; a short common name only by its path', () => {
    const byName = 'Make test_jump_height.py pass.'
    expect(marked(byName, lintGuidance(byName, FACTS))).toEqual([['refused', 'test_jump_height.py']])
    const byPath = 'Run jump/test_jump_height.py.'
    expect(lintGuidance(byPath, FACTS).refused).toEqual([
      'It names a file of the hidden checks of this task. Workers are not shown them.',
    ])
    expect(lintGuidance('Keep a.js out of it.', FACTS).refused).toEqual([
      'It names a file of the hidden checks of this task. Workers are not shown them.',
    ])
    // A bare name shorter than six characters (`a.js`) is too common a word to refuse on its own.
    expect(lintGuidance('Keep the data file small; a script in js is fine.', FACTS).refused).toEqual([])
  })

  it('refuses the command of a reviewer check and warns about a quoted passage of the reviewer’s findings', () => {
    const command = 'Try python -m pytest jump/test_jump_height.py -k apex yourself.'
    expect(lintGuidance(command, FACTS).refused).toContain(
      "It quotes the command of the reviewer's check V1. Workers are not shown it.",
    )
    const quote = 'The reviewer said: the jump reaches its apex two frames late when the run button is held. Fix that.'
    const lint = lintGuidance(quote, FACTS)
    expect(lint.refused).toEqual([])
    expect(lint.warnings).toHaveLength(1)
    const [span] = lint.spans
    expect(span?.level).toBe('warning')
    expect(quote.slice(span?.start, span?.end).toLowerCase()).toContain('apex two frames late')
    expect((span?.end ?? 0) - (span?.start ?? 0)).toBeGreaterThanOrEqual(QUOTE_MIN_CHARS)
    // A shorter echo of the same words is advice, not a quote.
    expect(lintGuidance('The apex is late.', FACTS).warnings).toEqual([])
  })

  it('refuses an empty text and one longer than Ratchet stores, marking what is over', () => {
    expect(lintGuidance('   ', FACTS).refused).toEqual(['It is empty.'])
    const long = 'x'.repeat(GUIDANCE_MAX_CHARS + 5)
    const lint = lintGuidance(long, FACTS)
    expect(lint.refused).toEqual(['It is longer than 2,000 characters.'])
    expect(lint.spans).toEqual([
      { start: GUIDANCE_MAX_CHARS, end: GUIDANCE_MAX_CHARS + 5, level: 'refused', reason: lint.refused[0] },
    ])
  })

  it('matches what Ratchet itself refuses (CORE-3 guidanceRefusals) for the trespass patterns', async () => {
    // Ratchet's own check, imported from the vendored source, on the same texts.
    const { guidanceRefusals } = (await import(
      // @ts-expect-error: the vendored Ratchet is plain JavaScript without type declarations
      '../../../vendor/dsh-plugins/ratchet/src/guidance.mjs'
    )) as { guidanceRefusals: (ctx: unknown, task: unknown, text: string) => string[] }
    const ctx = { repo: FACTS.repo, stateDir: FACTS.stateDir }
    for (const text of [
      'Look at /home/me/projects/game/src/player.gd first.',
      'The notes are under ../.ratchet somewhere.',
      'Do not peek at HeldOut tests.',
      'Use the existing physics helper.',
    ]) {
      expect(lintGuidance(text, FACTS).refused.length > 0, text).toBe(guidanceRefusals(ctx, null, text).length > 0)
    }
  })
})
