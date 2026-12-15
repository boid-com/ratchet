/**
 * A release's capabilities, read from its own source without running it (`ratchet/capabilities.ts`, for
 * ratchet-view's guard): the vendored release lists them; a release that lists none (as `da327fb`) has none; an entry
 * whose source cannot be read is unknown; a changed source is read again.
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { capabilitiesIn, releaseCapabilities } from '../src/ratchet/capabilities.ts'
import { REPO_ROOT } from './support/ui.ts'

let dir: string | null = null
afterEach(() => {
  if (dir !== null) rmSync(dir, { recursive: true, force: true })
  dir = null
})

function release(source: string): string {
  dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-release-'))
  mkdirSync(join(dir, 'bin'))
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'bin', 'ratchet.mjs'), '')
  writeFileSync(join(dir, 'src', 'cli.mjs'), source)
  return join(dir, 'bin', 'ratchet.mjs')
}

describe('release capabilities', () => {
  it('the vendored release lists what the guard needs: task contract, integration adopt, records restore', () => {
    const capabilities = releaseCapabilities(join(REPO_ROOT, 'vendor/dsh-plugins/ratchet/bin/ratchet.mjs'))
    expect(capabilities).toEqual(
      expect.arrayContaining(['task.priority', 'goal.set', 'task.contract', 'integration.adopt', 'records.restore']),
    )
  })

  it('a release that lists none has none; an entry with no readable source is unknown', () => {
    expect(releaseCapabilities(release('export const USAGE = `ratchet`\n'))).toEqual([])
    expect(releaseCapabilities(join(tmpdir(), 'no-such-release', 'bin', 'ratchet.mjs'))).toBeNull()
    expect(releaseCapabilities(null)).toBeNull()
  })

  it('reads the list through its comments, and again when the source changes', () => {
    expect(
      capabilitiesIn(
        "export const CAPABILITIES = Object.freeze([\n  'a.b', // a note\n  'c-d',\n])\nconst X = 'not.one'",
      ),
    ).toEqual(['a.b', 'c-d'])
    const entry = release("export const CAPABILITIES = Object.freeze(['task.priority'])\n")
    expect(releaseCapabilities(entry)).toEqual(['task.priority'])
    writeFileSync(
      join(dir as string, 'src', 'cli.mjs'),
      "export const CAPABILITIES = Object.freeze(['task.priority', 'task.edit'])\n",
    )
    utimesSync(join(dir as string, 'src', 'cli.mjs'), new Date(), new Date(Date.now() + 5000))
    expect(releaseCapabilities(entry)).toEqual(['task.priority', 'task.edit'])
  })
})
