import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { REPO_ROOT } from '../../sandbox/ratchet.ts'
import { manifest, manifestDiff } from '../manifest.ts'

const TRAP = join(REPO_ROOT, 'tools/safety/write-trap.mjs')
const FAKE = join(REPO_ROOT, 'tools/safety/fake-ratchet.mjs')
const dirs: string[] = []
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'ratchet-ui-safety-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** Run an ES module body under the write trap with `root` trapped; returns stdout lines and stderr. */
function underTrap(root: string, body: string) {
  const script = join(tmp(), 'probe.mjs')
  writeFileSync(script, body)
  const r = spawnSync(process.execPath, ['--import', TRAP, script], {
    encoding: 'utf8',
    env: { ...process.env, RATCHET_UI_WRITE_TRAP: root },
  })
  return { out: r.stdout.trim().split('\n'), err: r.stderr }
}

describe('the write trap (TESTING §4.1 machinery)', () => {
  it('refuses every kind of write under the trapped root, through named imports, promises and callbacks', () => {
    const root = tmp()
    mkdirSync(join(root, 'tasks'))
    writeFileSync(join(root, 'tasks', 'T1.json'), '{}')
    const outside = tmp()
    const { out, err } = underTrap(
      root,
      `import { writeFileSync, mkdirSync, renameSync, openSync, readFileSync, createWriteStream, unlinkSync, appendFile } from 'node:fs'
import { writeFile, rm } from 'node:fs/promises'
import fs from 'node:fs'
const R = ${JSON.stringify(root)}, O = ${JSON.stringify(outside)}
const tryIt = async (name, f) => { try { await f(); console.log(name + ':allowed') } catch (e) { console.log(name + ':' + e.code) } }
await tryIt('writeFileSync', () => writeFileSync(R + '/tasks/T1.json', 'x'))
await tryIt('mkdirSync', () => mkdirSync(R + '/new'))
await tryIt('renameSync', () => renameSync(R + '/tasks/T1.json', O + '/moved.json'))
await tryIt('openSync-w', () => openSync(R + '/tasks/T1.json', 'w'))
await tryIt('openSync-r', () => openSync(R + '/tasks/T1.json', 'r'))
await tryIt('createWriteStream', () => createWriteStream(R + '/log.txt'))
await tryIt('unlinkSync', () => unlinkSync(R + '/tasks/T1.json'))
await tryIt('promises.writeFile', () => writeFile(R + '/a.txt', 'x'))
await tryIt('promises.rm', () => rm(R + '/tasks', { recursive: true }))
await tryIt('fs.promises.writeFile', () => fs.promises.writeFile(R + '/b.txt', 'x'))
await tryIt('appendFile-callback', () => new Promise((ok, no) => appendFile(R + '/c.txt', 'x', (e) => (e ? no(e) : ok()))))
await tryIt('read', () => readFileSync(R + '/tasks/T1.json'))
await tryIt('write-outside', () => writeFileSync(O + '/fine.txt', 'x'))
`,
    )
    expect(out).toEqual([
      'writeFileSync:EROFS',
      'mkdirSync:EROFS',
      'renameSync:EROFS',
      'openSync-w:EROFS',
      'openSync-r:allowed',
      'createWriteStream:EROFS',
      'unlinkSync:EROFS',
      'promises.writeFile:EROFS',
      'promises.rm:EROFS',
      'fs.promises.writeFile:EROFS',
      'appendFile-callback:EROFS',
      'read:allowed',
      'write-outside:allowed',
    ])
    expect(err.match(/WRITE-TRAP /g)).toHaveLength(10)
    expect(readFileSync(join(root, 'tasks', 'T1.json'), 'utf8')).toBe('{}')
  })
})

describe('the manifest', () => {
  it('notices a changed byte, a touched file, a new file and a removed one, and nothing else', () => {
    const root = tmp()
    writeFileSync(join(root, 'a'), 'one')
    writeFileSync(join(root, 'b'), 'two')
    const before = manifest(root)
    expect(manifestDiff(before, manifest(root))).toEqual([])
    writeFileSync(join(root, 'a'), 'onE')
    writeFileSync(join(root, 'c'), 'new')
    rmSync(join(root, 'b'))
    expect(manifestDiff(before, manifest(root))).toEqual(['/a', '/b', '/c'])
  })
})

describe('the recording fake ratchet', () => {
  it('records every invocation and refuses', () => {
    const log = join(tmp(), 'calls.jsonl')
    const r = spawnSync(process.execPath, [FAKE, 'pause', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, FAKE_RATCHET_CALLS_LOG: log },
    })
    expect(r.status).toBe(3)
    expect(JSON.parse(readFileSync(log, 'utf8').trim()).argv).toEqual(['pause', '--json'])
  })
})

describe('the safety crawler covers every read route', () => {
  it('every GET route the server registers is read by readEverything or left out with a reason', async () => {
    const { READ_ROUTES, UNREAD_ROUTES } = await import('../exercise.ts')
    const sources = spawnSync('git', ['ls-files', 'packages/server/src'], { cwd: REPO_ROOT, encoding: 'utf8' })
      .stdout.split('\n')
      .filter((f) => f.endsWith('.ts'))
    const registered = new Set<string>()
    for (const file of sources) {
      const text = readFileSync(join(REPO_ROOT, file), 'utf8')
      for (const m of text.matchAll(/\.get\(\s*['`]([^'`]+)['`]/g))
        if (m[1]?.startsWith('/') || m[1] === '*') registered.add(m[1] as string)
    }
    registered.delete('/thing') // a doc comment's example in module.ts
    const known = new Set<string>([...READ_ROUTES, ...Object.keys(UNREAD_ROUTES)])
    expect([...registered].filter((route) => !known.has(route)).sort(), 'GET routes the crawler does not know').toEqual(
      [],
    )
    expect(
      [...READ_ROUTES].filter((route) => !registered.has(route)),
      'crawled routes the server no longer has',
    ).toEqual([])
  })
})
