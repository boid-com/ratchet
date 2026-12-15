import type { IntegrationEntry } from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import { countWithSomething, newestWithSomething, openingVersion } from '../../src/routes/review/opening.ts'

/** F-FU1 criterion 3: the rule that picks the version Review opens on. */
const c = (n: number) => n.toString(16).padStart(40, '0')
const entry = (n: number, previews: number, at = `2026-11-17T${String(10 + n).padStart(2, '0')}:00:00.000Z`) =>
  ({
    seq: n,
    at,
    kind: 'accept',
    from: c(n - 1),
    to: c(n),
    taskId: `T${n}`,
    attempt: 1,
    title: null,
    replayed: false,
    main: null,
    batch: null,
    reverted: [],
    culprit: null,
    takenOut: null,
    suite: { state: 'passed', on: c(n), batch: 1, at: null, failedBefore: null, byTry: false, since: null },
    fix: null,
    outside: null,
    changed: null,
    previews,
  }) satisfies IntegrationEntry

describe('the version Review opens on', () => {
  it('is the newest with something to look at, passing over the newer ones without', () => {
    // As on the real run: one version with screenshots and logs, the newer ones with nothing.
    const entries = [entry(1, 0), entry(2, 7), entry(3, 0), entry(4, 0), entry(5, 0)]
    expect(openingVersion(entries)).toEqual({ index: 1, skipped: 3, any: true })
    expect(countWithSomething(entries)).toBe(1)
  })

  it('is the newest when it has something, passing over nothing', () => {
    const entries = [entry(1, 2), entry(2, 0), entry(3, 1)]
    expect(openingVersion(entries)).toEqual({ index: 2, skipped: 0, any: true })
    expect(newestWithSomething(entries)).toBe(2)
  })

  it('is the newest when no version has anything, and says none has', () => {
    const entries = [entry(1, 0), entry(2, 0), entry(3, 0)]
    expect(openingVersion(entries)).toEqual({ index: 2, skipped: 0, any: false })
    expect(newestWithSomething(entries)).toBe(-1)
    expect(openingVersion([])).toEqual({ index: -1, skipped: 0, any: false })
  })

  it('in the past, is the newest with something at that moment, not the newest now', () => {
    const now = [entry(1, 0), entry(2, 3), entry(3, 0), entry(4, 0), entry(5, 4), entry(6, 0)]
    expect(openingVersion(now).index).toBe(4)
    // The timeline of a moment holds the versions up to it (the server cuts it so, REV-8): at 14:30 the fifth
    // version, the newest with something today, did not exist yet.
    const moment = Date.parse('2026-11-17T14:30:00Z')
    const then = now.filter((e) => Date.parse(e.at) <= moment)
    expect(then).toHaveLength(4)
    expect(openingVersion(then)).toEqual({ index: 1, skipped: 2, any: true })
    // Before anything with something existed: the newest then, and nothing to look at anywhere.
    const earlier = now.filter((e) => Date.parse(e.at) <= Date.parse('2026-11-17T11:30:00Z'))
    expect(openingVersion(earlier)).toEqual({ index: 0, skipped: 0, any: false })
  })
})
