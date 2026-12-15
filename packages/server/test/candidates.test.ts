import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { projectId } from '../src/ratchet/paths.ts'
import { findCandidates } from '../src/registry/candidates.ts'
import { parseUnit, readTickUnits, unitWords } from '../src/registry/units.ts'

/** A directory that looks like a Ratchet project to a reader: `<repo>/.ratchet/config.json`. */
function fakeProject(root: string, name: string, stateName = '.ratchet'): { repo: string; stateDir: string } {
  const repo = join(root, name)
  mkdirSync(join(repo, stateName), { recursive: true })
  writeFileSync(join(repo, stateName, 'config.json'), '{"version":1}')
  return { repo: realpathSync(repo), stateDir: realpathSync(join(repo, stateName)) }
}

describe('WP A4.3: candidates on the host', () => {
  let root: string
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet-ui-candidates-')))
    for (const dir of ['systemd', 'cache/ratchet', 'search']) mkdirSync(join(root, dir), { recursive: true })
  })
  afterEach(() => {
    chmodSync(join(root, 'search'), 0o755)
    rmSync(root, { recursive: true, force: true })
  })

  it('finds a project from its timer unit (with a drop-in), its work root and the search, and says how', () => {
    const scheduled = fakeProject(join(root, 'elsewhere'), 'demo-site', 'state')
    const slug = projectId(scheduled.repo, scheduled.stateDir)
    const unit = `ratchet-tick-${slug}.service`
    writeFileSync(
      join(root, 'systemd', unit),
      `[Service]\nType=oneshot\nWorkingDirectory=${scheduled.repo}\nExecStart="/usr/bin/node" "/old/release/ratchet/bin/ratchet.mjs" "tick" "--repo" "${scheduled.repo}" "--state" "${scheduled.stateDir}"\n`,
    )
    mkdirSync(join(root, 'systemd', `${unit}.d`))
    writeFileSync(
      join(root, 'systemd', `${unit}.d`, 'run-window.conf'),
      `[Service]\nExecStart=\nExecStart="/usr/bin/node" "/new/release/ratchet/bin/ratchet.mjs" tick --repo "${scheduled.repo}" --state "${scheduled.stateDir}"\n`,
    )
    const searched = fakeProject(join(root, 'search', 'work'), 'demo-lib')
    const hash = createHash('sha256').update(searched.repo).digest('hex').slice(0, 8)
    mkdirSync(join(root, 'cache', 'ratchet', `${basename(searched.repo)}-${hash}`))
    mkdirSync(join(root, 'cache', 'ratchet', 'leases'))

    const candidates = findCandidates({
      systemdDirs: [join(root, 'systemd')],
      ratchetCache: join(root, 'cache', 'ratchet'),
      searchRoots: [join(root, 'search')],
      registered: new Set([projectId(searched.repo, searched.stateDir)]),
    })
    expect(candidates).toEqual([
      {
        repo: scheduled.repo,
        stateDir: scheduled.stateDir,
        found: [{ how: 'timer-unit', evidence: unit }],
        id: slug,
        registered: false,
      },
      {
        repo: searched.repo,
        stateDir: searched.stateDir,
        found: [
          { how: 'search', evidence: join(searched.stateDir, 'config.json') },
          { how: 'work-root', evidence: join(root, 'cache', 'ratchet', `${basename(searched.repo)}-${hash}`) },
        ],
        id: projectId(searched.repo, searched.stateDir),
        registered: true,
      },
    ])
    expect(readTickUnits(join(root, 'systemd'))[0]?.entry).toBe('/new/release/ratchet/bin/ratchet.mjs')
  })

  it('never reports a path it cannot read', () => {
    const hidden = fakeProject(join(root, 'search'), 'locked')
    chmodSync(hidden.stateDir, 0o000)
    const gone = join(root, 'missing')
    writeFileSync(
      join(root, 'systemd', 'ratchet-tick-missing-00000000.service'),
      `[Service]\nExecStart=/usr/bin/node /r/bin/ratchet.mjs tick --repo ${gone} --state ${gone}/.ratchet\n`,
    )
    try {
      const candidates = findCandidates({
        systemdDirs: [join(root, 'systemd')],
        ratchetCache: join(root, 'cache', 'ratchet'),
        searchRoots: [join(root, 'search')],
      })
      expect(candidates).toEqual([])
    } finally {
      chmodSync(hidden.stateDir, 0o755)
    }
  })

  it('reads systemd command lines and drop-ins as systemd does', () => {
    expect(unitWords(`"/usr/bin/node" "/a b/ratchet.mjs" tick --repo '/x y' --state=/s`)).toEqual([
      '/usr/bin/node',
      '/a b/ratchet.mjs',
      'tick',
      '--repo',
      '/x y',
      '--state=/s',
    ])
    expect(parseUnit(['ExecStart=/a\nWorkingDirectory=/w', 'ExecStart=', 'ExecStart=/b'])).toEqual({
      execStart: '/b',
      workingDirectory: '/w',
    })
    expect(parseUnit(['ExecStart=/a', 'ExecStart='])).toEqual({ execStart: null, workingDirectory: null })
  })
})
