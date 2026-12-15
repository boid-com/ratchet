import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  directiveChars,
  directiveProblems,
  lineAndColumn,
  REDACTED_TEXT,
  storedDirectiveText,
  trespassSpans,
} from '../src/index.ts'

const PROJECT = {
  repo: '/home/operator/projects/sample-workspace',
  stateDir: '/home/operator/projects/sample-workspace/.ratchet',
}

describe('directive measures (WP G1, DIR-1)', () => {
  it('measures as Ratchet stores: trailing white space becomes one newline, UTF-16 units', () => {
    expect(storedDirectiveText('# Decisions\n\n- one  \n\n\n')).toBe('# Decisions\n\n- one\n')
    expect(directiveChars('abc')).toBe(4)
    expect(directiveChars('   \n')).toBe(0)
    expect(directiveChars('')).toBe(0)
    expect(directiveChars('😀')).toBe(3)
  })

  it('finds line and column of an offset', () => {
    expect(lineAndColumn('ab\ncd\nef', 4)).toEqual({ line: 2, column: 2 })
    expect(lineAndColumn('abc', 0)).toEqual({ line: 1, column: 1 })
  })
})

describe('trespass check (WP G1.2, DIR-3, ARCHITECTURE §9.5)', () => {
  it('names each pattern with its place in the text', () => {
    const text = [
      'Keep the jungle route.',
      'Never open /home/operator/projects/sample-workspace/.ratchet/tasks directly.',
      'The HeldOut checks stay secret.',
      'Build in /home/operator/projects/sample-workspace and nowhere else.',
      'A path like foo/.ratchet/x is also off limits.',
    ].join('\n')
    const spans = trespassSpans(text, PROJECT)
    expect(spans.map((span) => [span.label, span.found])).toEqual([
      ['the state directory', '/home/operator/projects/sample-workspace/.ratchet'],
      ['heldout', 'HeldOut'],
      ['the project repository', '/home/operator/projects/sample-workspace'],
      ['/.ratchet', '/.ratchet'],
    ])
    for (const span of spans) expect(text.slice(span.start, span.end)).toBe(span.found)
  })

  it('is stricter than Ratchet for a path that closes a sentence: the worker would name that path', () => {
    expect(trespassSpans(`Build only in ${PROJECT.repo}.`, PROJECT).map((span) => span.found)).toEqual([PROJECT.repo])
    expect(trespassSpans(`Look in ${PROJECT.repo}, then stop`, PROJECT)).toHaveLength(1)
    expect(trespassSpans(`Never touch a/.ratchet.`, PROJECT)).toHaveLength(1)
    // Still a different file: `.old` continues the name.
    expect(trespassSpans(`See ${PROJECT.repo}.old/x`, PROJECT)).toEqual([])
  })

  it('leaves alone what Ratchet leaves alone: a longer sibling path, .ratchetrc, prose', () => {
    expect(trespassSpans('see /home/operator/projects/sample-workspace-old/x', PROJECT)).toEqual([])
    expect(trespassSpans('the file foo/.ratchetrc is fine', PROJECT)).toEqual([])
    expect(trespassSpans('Prefer the ratchet commands; never edit state by hand.', PROJECT)).toEqual([])
  })

  it('agrees with Ratchet’s own trespass matcher on every sample', async () => {
    // Ratchet's own monitor, to prove the check refuses exactly what Ratchet would kill a worker for.
    const path = fileURLToPath(new URL('../../../vendor/dsh-plugins/ratchet/src/monitor.mjs', import.meta.url))
    const monitor = (await import(path)) as {
      trespassPatterns: (project: { repo: string; stateDir: string }) => unknown[]
      trespassMatcher: (rules: { patterns: unknown[] }) => (input: unknown) => { label: string }[]
    }
    const ratchet = monitor.trespassMatcher({ patterns: monitor.trespassPatterns(PROJECT) })
    const samples = [
      'plain words',
      `cat ${PROJECT.repo}/src/main.gd`,
      `cat ${PROJECT.repo}`,
      `${PROJECT.repo}x`,
      `x${PROJECT.repo}`,
      `ls ${PROJECT.stateDir}`,
      'a/.ratchet',
      'a/.ratchet/b',
      'a/.ratchetx',
      'HELDOUT',
      'withheldoutside',
      `${PROJECT.repo.toUpperCase()}/a`,
      `@${PROJECT.repo}`,
      `"${PROJECT.repo}"`,
    ]
    for (const sample of samples) {
      const ours = new Set(trespassSpans(sample, PROJECT).map((span) => span.label))
      const theirs = new Set(ratchet(sample).map((hit) => hit.label))
      // Naming the state directory also names the repository and `/.ratchet` inside it: Ratchet lists all
      // three, we point at the longer span once. Either way the text is refused.
      if (theirs.has('the state directory')) {
        theirs.delete('the project repository')
        theirs.delete('/.ratchet')
      }
      expect([...ours].sort(), sample).toEqual([...theirs].sort())
    }
  })
})

describe('directive problems (WP G1.1, G1.2)', () => {
  it('refuses over the limit with by how much, an empty decisions text, and a redacted marker', () => {
    const over = directiveProblems('decisions', 'x'.repeat(6000), PROJECT, 6000)
    expect(over.map((p) => p.code)).toEqual(['over-limit'])
    expect(over[0]?.message).toContain('6,001 characters is over the limit of 6,000')
    expect(over[0]?.message).toContain('Shorten it by 1')
    expect(directiveProblems('decisions', 'x'.repeat(5999), PROJECT, 6000)).toEqual([])
    expect(directiveProblems('decisions', '  \n', PROJECT, 6000).map((p) => p.code)).toEqual(['empty'])
    expect(directiveProblems('lessons', '', PROJECT, 20000)).toEqual([])
    const hidden = directiveProblems('lessons', `- key: ${REDACTED_TEXT}`, PROJECT, 20000)
    expect(hidden.map((p) => p.code)).toEqual(['redacted'])
    expect(hidden[0]?.span).toEqual({ start: 7, end: 7 + REDACTED_TEXT.length })
  })

  it('names the line and column of a trespass', () => {
    const [problem] = directiveProblems('lessons', 'ok\n  heldout tests', PROJECT, 20000)
    expect(problem?.message).toMatch(/^Line 2, column 3 names "heldout"/)
  })

  it('also refuses other spellings the server knows (real paths)', () => {
    const spans = trespassSpans('see /srv/real/platformer/x', PROJECT, { repo: ['/srv/real/platformer'] })
    expect(spans.map((span) => span.label)).toEqual(['the project repository'])
  })
})
