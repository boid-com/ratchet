/**
 * RS-CMD: the project's own Ratchet line, shared by the server's remedies and the browser's copy lines; ruling 41:
 * the one Ratchet it names, the same the page describes and the buttons run.
 */
import { describe, expect, it } from 'vitest'
import { projectRatchet, ratchetLineFor, ratchetLineOf, UNKNOWN_RATCHET, withRatchetLine } from '../src/index.ts'

const project = (
  over: { schedule?: string | null; cli?: string | null; stateDir?: string; mode?: 'operate' | 'observe' } = {},
) => ({
  repo: '/home/o/proj',
  stateDir: over.stateDir ?? '/home/o/proj/.ratchet',
  mode: over.mode ?? ('operate' as const),
  ratchet: { cli: over.cli ?? null, schedule: over.schedule ?? null },
})
const lineOf = (record: ReturnType<typeof project>) => ratchetLineOf(record, projectRatchet(record, null).entry)

describe('one Ratchet per project (ruling 41)', () => {
  const VENDORED = '/ui/vendor/dsh-plugins/ratchet/bin/ratchet.mjs'
  it('operate: the schedule’s, else the registered one, else the vendored copy, only with neither', () => {
    expect(projectRatchet(project({ schedule: '/r/x/bin/ratchet.mjs' }), VENDORED)).toEqual({
      entry: '/r/x/bin/ratchet.mjs',
      source: 'schedule',
      unused: null,
    })
    expect(projectRatchet(project({ cli: '/r/y/bin/ratchet.mjs' }), VENDORED)).toEqual({
      entry: '/r/y/bin/ratchet.mjs',
      source: 'registered',
      unused: null,
    })
    expect(projectRatchet(project(), VENDORED)).toEqual({ entry: VENDORED, source: 'vendored', unused: null })
    // The vendored copy is never chosen over a schedule that runs another release.
    expect(projectRatchet(project({ schedule: '/r/x/bin/ratchet.mjs' }), VENDORED).entry).not.toBe(VENDORED)
  })

  it('where the schedule’s and a registered entry differ, the schedule’s acts and the registered one is named unused', () => {
    expect(
      projectRatchet(project({ schedule: '/r/x/bin/ratchet.mjs', cli: '/r/y/bin/ratchet.mjs' }), VENDORED),
    ).toEqual({
      entry: '/r/x/bin/ratchet.mjs',
      source: 'schedule',
      unused: '/r/y/bin/ratchet.mjs',
    })
    expect(
      projectRatchet(project({ schedule: '/r/x/bin/ratchet.mjs', cli: '/r/x/bin/ratchet.mjs' }), VENDORED).unused,
    ).toBeNull()
  })

  it('observe-only: the schedule’s, else the registered one, else none; never the vendored copy', () => {
    expect(projectRatchet(project({ mode: 'observe', schedule: '/r/x/bin/ratchet.mjs' }), VENDORED).entry).toBe(
      '/r/x/bin/ratchet.mjs',
    )
    expect(projectRatchet(project({ mode: 'observe', cli: '/r/y/bin/ratchet.mjs' }), VENDORED).entry).toBe(
      '/r/y/bin/ratchet.mjs',
    )
    expect(projectRatchet(project({ mode: 'observe' }), VENDORED)).toEqual({ entry: null, source: null, unused: null })
  })

  it('the browser, which does not know the vendored copy, names none for a project that would use it', () => {
    expect(projectRatchet(project(), null).entry).toBeNull()
  })
})

describe('the project’s own Ratchet line (RS-CMD)', () => {
  it('names the release the cycles run, the repository, and the state only when it is not the default', () => {
    expect(lineOf(project({ schedule: '/r/da327fb/ratchet/bin/ratchet.mjs', cli: '/v/ratchet.mjs' }))).toEqual({
      argv: ['node', '/r/da327fb/ratchet/bin/ratchet.mjs', '--repo', '/home/o/proj'],
      line: 'node /r/da327fb/ratchet/bin/ratchet.mjs --repo /home/o/proj',
    })
    expect(lineOf(project({ cli: '/v/ratchet.mjs', stateDir: '/elsewhere/state dir' }))?.line).toBe(
      "node /v/ratchet.mjs --repo /home/o/proj --state '/elsewhere/state dir'",
    )
    expect(lineOf(project())).toBeNull()
  })

  it('a command in Ratchet’s usage form starts with that line, or says the line is not known', () => {
    const line = lineOf(project({ cli: '/v/ratchet.mjs' }))
    expect(withRatchetLine('ratchet resume', line)).toBe('node /v/ratchet.mjs --repo /home/o/proj resume')
    expect(withRatchetLine('ratchet plan --guidance "<x>"', null)).toBe(`${UNKNOWN_RATCHET} plan --guidance "<x>"`)
    // Only the program is replaced, never a word that merely starts with it.
    expect(withRatchetLine('ratchets resume', line)).toBe('ratchets resume')
  })

  it('takes the server’s line where it sent one, even none; works it out only for a view from before it', () => {
    const served = {
      argv: ['node', '/s/ratchet.mjs', '--repo', '/home/o/proj'],
      line: 'node /s/ratchet.mjs --repo /home/o/proj',
    }
    const record = project({ cli: '/v/ratchet.mjs' })
    expect(ratchetLineFor(served, record)).toBe(served)
    expect(ratchetLineFor(null, record)).toBeNull()
    expect(ratchetLineFor(undefined, record)?.line).toBe('node /v/ratchet.mjs --repo /home/o/proj')
    expect(ratchetLineFor(undefined, null)).toBeNull()
  })
})
