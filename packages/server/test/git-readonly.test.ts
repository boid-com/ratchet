import { execFileSync } from 'node:child_process'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  ALLOWED_GIT_SUBCOMMANDS,
  assertCommitId,
  createReadonlyGit,
  GitRefusedError,
  gitArgv,
  gitEnv,
} from '../src/git/readonly.ts'

const ENV = {
  ...gitEnv(),
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@localhost',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@localhost',
}
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim()

/** Every path under `root` with its size, mtime and inode: any write, rename or index refresh changes it. */
function manifest(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      const stat = lstatSync(path)
      out.push(`${path} ${stat.size} ${stat.mtimeMs} ${stat.ino} ${stat.mode}`)
      if (stat.isDirectory()) walk(path)
    }
  }
  walk(root)
  return out
}

function setWritable(root: string, writable: boolean) {
  const walk = (path: string) => {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) return
    chmodSync(path, writable ? stat.mode | 0o200 : stat.mode & ~0o222)
    if (stat.isDirectory()) for (const name of readdirSync(path)) walk(join(path, name))
  }
  walk(root)
}

describe('read-only git (ruling 4, WP E1.1)', () => {
  let base: string
  let repo: string
  let exportRoot: string
  let first: string
  let second: string

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'ratchet-ui-git-'))
    repo = join(base, 'repo')
    exportRoot = join(base, 'previews')
    mkdirSync(repo)
    mkdirSync(exportRoot)
    sh(repo, 'init', '-q', '-b', 'main')
    mkdirSync(join(repo, 'site'))
    writeFileSync(join(repo, 'site', 'index.html'), '<h1>one</h1>\n')
    writeFileSync(join(repo, 'README.md'), 'hello\n')
    sh(repo, 'add', '-A')
    sh(repo, 'commit', '-q', '-m', 'first')
    first = sh(repo, 'rev-parse', 'HEAD')
    writeFileSync(join(repo, 'site', 'index.html'), '<h1>two</h1>\n')
    sh(repo, 'commit', '-q', '-am', 'second')
    second = sh(repo, 'rev-parse', 'HEAD')
    sh(repo, 'update-ref', 'refs/heads/ratchet/integration', second)
    setWritable(repo, false)
  })

  afterAll(() => {
    setWritable(repo, true)
    rmSync(base, { recursive: true, force: true })
  })

  it('refuses every subcommand outside the allow-list', () => {
    for (const sub of [
      'status',
      'gc',
      'fetch',
      'checkout',
      'worktree',
      'update-ref',
      'stash',
      'commit',
      'reset',
      'push',
      'prune',
      'config',
      'clone',
      'reflog',
      'branch',
      'tag',
      'notes',
      'repack',
      'maintenance',
    ]) {
      expect(() => gitArgv('/r', sub, []), sub).toThrow(GitRefusedError)
    }
  })

  it('refuses options that write files, run programs, read outside the repository or go to the network', () => {
    const bad: [string, string[]][] = [
      ['log', ['--output=/tmp/x']],
      ['diff', ['--output', '/tmp/x']],
      ['archive', ['-o', '/tmp/x.tar', 'HEAD']],
      ['archive', ['--remote=ssh://example.invalid/r', 'HEAD']],
      ['archive', ['--exec=/bin/sh', 'HEAD']],
      ['diff', ['--no-index', '/etc/passwd', '/etc/hosts']],
      ['diff', ['--ext-diff']],
      ['show', ['--textconv', 'HEAD']],
      ['cat-file', ['--filters', 'HEAD:README.md']],
      ['log', ['--git-dir=/elsewhere']],
      ['log', ['a\0b']],
    ]
    for (const [sub, args] of bad)
      expect(() => gitArgv('/r', sub, args), `${sub} ${args.join(' ')}`).toThrow(GitRefusedError)
  })

  it('always passes --no-optional-locks first, turns off gc, fsmonitor and external diff, and strips GIT_* and RATCHET_*', () => {
    for (const sub of ALLOWED_GIT_SUBCOMMANDS) {
      const argv = gitArgv('/r', sub, [])
      expect(argv[0]).toBe('--no-optional-locks')
      expect(argv).toContain('gc.auto=0')
      expect(argv).toContain('core.fsmonitor=false')
      expect(argv.slice(argv.indexOf('-C'), argv.indexOf('-C') + 3)).toEqual(['-C', '/r', sub])
    }
    expect(gitArgv('/r', 'diff', ['a', 'b'])).toEqual(expect.arrayContaining(['--no-ext-diff', '--no-textconv']))
    const env = gitEnv({ PATH: '/bin', GIT_DIR: '/x', GIT_INDEX_FILE: '/y', RATCHET_STATE: '/z', HOME: '/h' })
    expect(env).toEqual({ PATH: '/bin', HOME: '/h', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' })
  })

  it('works against a repository in a read-only directory tree and changes nothing in it', async () => {
    const before = manifest(repo)
    const planted = process.env.GIT_DIR
    process.env.GIT_DIR = join(base, 'not-a-repo') // an inherited GIT_DIR must not redirect the call
    try {
      const git = createReadonlyGit(repo, { exportRoots: [exportRoot] })
      expect((await git.text('rev-parse', ['ratchet/integration'])).trim()).toBe(second)
      expect(await git.text('for-each-ref', ['--format=%(refname)', 'refs/heads/ratchet/'])).toContain(
        'refs/heads/ratchet/integration',
      )
      expect((await git.text('log', ['--format=%s', 'ratchet/integration'])).trim().split('\n')).toEqual([
        'second',
        'first',
      ])
      expect(await git.text('show', [`${first}:site/index.html`])).toBe('<h1>one</h1>\n')
      expect(await git.text('cat-file', ['-t', second])).toBe('commit\n')
      expect(await git.text('ls-tree', ['-r', '--name-only', second])).toBe('README.md\nsite/index.html\n')
      expect(await git.text('diff', ['--shortstat', first, second])).toMatch(
        /1 file changed, 1 insertion\(\+\), 1 deletion\(-\)/,
      )
      expect((await git.text('merge-base', [first, second])).trim()).toBe(first)
      expect(await git.text('cat-file', ['--batch'], { input: `${first}:README.md\n` })).toContain('hello')
      const dest = join(exportRoot, first)
      mkdirSync(dest)
      await git.exportTree(first, dest, ['site'])
      expect(readFileSync(join(dest, 'site', 'index.html'), 'utf8')).toBe('<h1>one</h1>\n')
      expect(() => lstatSync(join(dest, 'README.md'))).toThrow()
    } finally {
      if (planted === undefined) delete process.env.GIT_DIR
      else process.env.GIT_DIR = planted
    }
    expect(manifest(repo)).toEqual(before)
  })

  it('exports only under its own export roots and only full commit ids', async () => {
    const git = createReadonlyGit(repo, { exportRoots: [exportRoot] })
    await expect(git.exportTree(first, join(base, 'elsewhere'))).rejects.toThrow(GitRefusedError)
    await expect(git.exportTree(first, exportRoot)).rejects.toThrow(GitRefusedError) // the root itself is not a destination
    await expect(git.exportTree('HEAD', join(exportRoot, 'x'))).rejects.toThrow(GitRefusedError)
    await expect(git.exportTree(first, join(exportRoot, 'y'), ['../outside'])).rejects.toThrow(GitRefusedError)
    expect(() => assertCommitId('--output=/tmp/x')).toThrow(GitRefusedError)
    expect(assertCommitId(first)).toBe(first)
  })

  it('reports a failing call as an error with git’s message, not as empty output', async () => {
    const git = createReadonlyGit(repo)
    await expect(git.text('rev-parse', ['--verify', 'refs/heads/does-not-exist'])).rejects.toMatchObject({
      code: 'E_GIT_FAILED',
    })
  })
})
