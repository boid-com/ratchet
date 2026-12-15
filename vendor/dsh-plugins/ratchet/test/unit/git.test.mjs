import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync,
  statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, test as runTest } from 'node:test'
import { createManualClock } from '../../src/clock.mjs'
import { RatchetError, exitCodeFor } from '../../src/errors.mjs'
import {
  GIT_GLOBAL_ARGS, HARNESS_IDENTITY, MIN_GIT_VERSION, REQUIRED_CONFIG, assertGitVersion, checkGitVersion, createGit,
  findRepository, gitArgs, gitEnv, initRepository, parseGitVersion, runGit,
} from '../../src/git.mjs'

const created = []
/** A fresh directory whose name contains a space, as paths on real machines do. */
function tmp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet git ')))
  created.push(dir)
  return dir
}
after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

/**
 * Every test builds its own repositories in its own temporary directories, and most of the time goes
 * into git processes, so the tests are collected here and run a few at a time (see the end of the file).
 */
const collected = []
const test = (name, fn) => collected.push([name, fn])

/** The environment of the human's own git: nothing inherited that could point git elsewhere. */
const HUMAN_ENV = (() => {
  const env = { ...process.env }
  for (const name of Object.keys(env)) {
    if (name.startsWith('GIT_')) delete env[name]
  }
  return {
    ...env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 'Test Human',
    GIT_AUTHOR_EMAIL: 'human@example.invalid',
    GIT_COMMITTER_NAME: 'Test Human',
    GIT_COMMITTER_EMAIL: 'human@example.invalid',
  }
})()

/** Run the human's git (not the wrapper under test). */
function human(cwd, args, { allowFail = false } = {}) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: HUMAN_ENV })
  if (r.status !== 0 && !allowFail) throw new Error(`git ${args.join(' ')} failed (${r.status}) in ${cwd}\n${r.stderr}`)
  return { code: r.status, stdout: r.stdout.replace(/\n$/, ''), stderr: r.stderr }
}

function write(dir, rel, content) {
  const file = join(dir, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
  return file
}

/** A repository with one commit on `main`, in a directory with a space in its path. */
function makeRepo(files = { 'src/a.txt': 'alpha\n', 'test/a.test.txt': 'expect alpha\n' }) {
  const dir = join(tmp(), 'project repo')
  mkdirSync(dir)
  human(dir, ['init', '-q', '-b', 'main'])
  for (const [rel, content] of Object.entries(files)) write(dir, rel, content)
  human(dir, ['add', '-A'])
  human(dir, ['commit', '-q', '--allow-empty', '-m', 'initial'])
  return { dir, head: human(dir, ['rev-parse', 'HEAD']).stdout }
}

/** Commit the working tree of the human's repository; returns the commit id. */
function commitAll(dir, message = 'change') {
  human(dir, ['add', '-A'])
  human(dir, ['commit', '-q', '--allow-empty', '-m', message])
  return human(dir, ['rev-parse', 'HEAD']).stdout
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex')

/** Everything about the human's side of a repository that ratchet must never change. */
function fingerprint(dir) {
  const files = {}
  const walk = (abs, rel) => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      if (rel === '' && entry.name === '.git') continue
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) walk(join(abs, entry.name), childRel)
      else if (entry.isSymbolicLink()) files[childRel] = `-> ${readlinkSync(join(abs, entry.name))}`
      else files[childRel] = sha256(readFileSync(join(abs, entry.name)))
    }
  }
  walk(dir, '')
  return {
    head: human(dir, ['rev-parse', 'HEAD']).stdout,
    headRef: human(dir, ['symbolic-ref', '-q', 'HEAD'], { allowFail: true }).stdout,
    index: existsSync(join(dir, '.git', 'index')) ? sha256(readFileSync(join(dir, '.git', 'index'))) : null,
    status: human(dir, ['status', '--porcelain']).stdout,
    otherRefs: human(dir, ['for-each-ref', '--format=%(refname) %(objectname)']).stdout.split('\n').filter((line) => !line.startsWith('refs/heads/ratchet/')),
    worktrees: human(dir, ['worktree', 'list', '--porcelain']).stdout,
    stash: human(dir, ['stash', 'list']).stdout,
    files,
  }
}

const isError = (code) => (error) => error instanceof RatchetError && error.code === code

function looseObjects(dir) {
  const objects = join(dir, '.git', 'objects')
  let count = 0
  for (const name of readdirSync(objects)) {
    if (/^[0-9a-f]{2}$/.test(name)) count += readdirSync(join(objects, name)).length
  }
  return count
}

// ---------------------------------------------------------------------------------------------
// The wrapper (section 2, "Git wrapper")
// ---------------------------------------------------------------------------------------------

test('wrapper arguments: the five settings of section 2 come before the subcommand, with no pager', () => {
  assert.deepEqual([...REQUIRED_CONFIG], [
    'core.hooksPath=/dev/null', 'commit.gpgSign=false', 'tag.gpgSign=false', 'core.fsmonitor=false', 'core.excludesFile=',
  ])
  const args = gitArgs(['rev-parse', 'HEAD'])
  assert.deepEqual(args.slice(-2), ['rev-parse', 'HEAD'])
  const before = args.slice(0, -2)
  assert.deepEqual(before, [...GIT_GLOBAL_ARGS])
  for (const setting of REQUIRED_CONFIG) {
    const at = before.indexOf(setting)
    assert.ok(at > 0 && before[at - 1] === '-c', `-c ${setting} is passed`)
  }
  assert.ok(before.includes('--no-pager'))
})

test('wrapper environment: harness identity, no prompt, no editor or pager, system and global config ignored, nothing inherited from GIT_*', () => {
  const env = gitEnv({
    PATH: '/usr/bin',
    HOME: '/home/someone',
    GIT_DIR: '/elsewhere/.git',
    GIT_WORK_TREE: '/elsewhere',
    GIT_INDEX_FILE: '/elsewhere/.git/index',
    GIT_AUTHOR_NAME: 'Someone Else',
    GIT_COMMITTER_EMAIL: 'else@example.invalid',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: '/evil/hooks',
    GIT_CONFIG_GLOBAL: '/home/someone/.gitconfig',
    GIT_EXTERNAL_DIFF: '/evil/diff',
    GIT_SSH_COMMAND: 'evil',
    GIT_EXEC_PATH: '/custom/libexec',
    RATCHET_STATE: '/state',
  }, { date: new Date('2026-03-04T05:06:07Z') })
  assert.equal(env.GIT_AUTHOR_NAME, 'ratchet')
  assert.equal(env.GIT_AUTHOR_EMAIL, 'ratchet@localhost')
  assert.equal(env.GIT_COMMITTER_NAME, 'ratchet')
  assert.equal(env.GIT_COMMITTER_EMAIL, 'ratchet@localhost')
  assert.deepEqual({ ...HARNESS_IDENTITY }, { name: 'ratchet', email: 'ratchet@localhost' })
  assert.equal(env.GIT_TERMINAL_PROMPT, '0')
  assert.equal(env.GIT_CONFIG_GLOBAL, '/dev/null')
  assert.equal(env.GIT_CONFIG_SYSTEM, '/dev/null')
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1')
  assert.equal(env.GIT_PAGER, 'cat')
  assert.equal(env.PAGER, 'cat')
  assert.equal(env.GIT_EDITOR, 'true')
  assert.equal(env.GIT_AUTHOR_DATE, `@${Date.parse('2026-03-04T05:06:07Z') / 1000} +0000`)
  assert.equal(env.GIT_COMMITTER_DATE, env.GIT_AUTHOR_DATE)
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_EXTERNAL_DIFF', 'GIT_SSH_COMMAND', 'RATCHET_STATE']) {
    assert.equal(env[name], undefined, `${name} is not inherited`)
  }
  assert.equal(env.GIT_EXEC_PATH, '/custom/libexec', 'where git finds its own programs is kept')
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.HOME, '/home/someone')
  assert.equal(gitEnv({ PATH: '/bin' }).GIT_AUTHOR_DATE, undefined, 'no date without a clock')
  assert.equal(gitEnv({ PATH: '/bin' }, { extra: { GIT_DIR: '/x', PAGER: null } }).GIT_DIR, '/x')
  assert.equal(gitEnv({ PATH: '/bin' }, { extra: { PAGER: null } }).PAGER, undefined)
})

test('commits carry the harness identity and the clock\'s date, whatever the caller\'s environment and global config say', async () => {
  const repo = makeRepo()
  const home = tmp()
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Global Evil\n\temail = evil@example.invalid\n')
  const clock = createManualClock({ now: '2026-02-03T04:05:06.000Z' })
  const git = createGit({
    repo: repo.dir,
    clock,
    env: { ...process.env, HOME: home, GIT_AUTHOR_NAME: 'Env Evil', GIT_COMMITTER_NAME: 'Env Evil', GIT_AUTHOR_EMAIL: 'env@example.invalid' },
  })
  const { commit } = await git.buildCommit({ base: repo.head, parents: [repo.head], files: { 'new.txt': 'x\n' }, message: 'by ratchet' })
  const shown = human(repo.dir, ['show', '-s', '--format=%an <%ae>|%cn <%ce>|%at|%ct|%s', commit]).stdout
  const epoch = Date.parse('2026-02-03T04:05:06.000Z') / 1000
  assert.equal(shown, `ratchet <ratchet@localhost>|ratchet <ratchet@localhost>|${epoch}|${epoch}|by ratchet`)
})

test('hooks never run: neither the repository\'s hooks nor a configured core.hooksPath', async () => {
  const repo = makeRepo()
  const marker = join(tmp(), 'hook ran')
  const hook = `#!/bin/sh\necho ran >> "${marker}"\n`
  write(repo.dir, '.git/hooks/reference-transaction', hook)
  chmodSync(join(repo.dir, '.git/hooks/reference-transaction'), 0o755)

  // Sanity: the human's git does run the hook.
  human(repo.dir, ['update-ref', 'refs/heads/probe', repo.head])
  assert.ok(existsSync(marker), 'the hook works when git is run without the wrapper')
  human(repo.dir, ['update-ref', '-d', 'refs/heads/probe'])
  unlinkSync(marker)

  const git = createGit({ repo: repo.dir })
  assert.deepEqual(await git.updateRef('refs/heads/ratchet/integration', repo.head, null), { ok: true })
  assert.ok(!existsSync(marker), 'the repository hook did not run')

  const hooksDir = join(tmp(), 'custom hooks')
  write(hooksDir, 'reference-transaction', hook)
  chmodSync(join(hooksDir, 'reference-transaction'), 0o755)
  human(repo.dir, ['config', 'core.hooksPath', hooksDir])
  assert.deepEqual(await git.deleteRef('refs/heads/ratchet/integration', repo.head), { ok: true, existed: true })
  assert.ok(!existsSync(marker), 'a configured core.hooksPath is overridden')
})

test('signing is off even when the repository and the global config turn it on with a broken gpg', async () => {
  const repo = makeRepo()
  human(repo.dir, ['config', 'commit.gpgSign', 'true'])
  human(repo.dir, ['config', 'tag.gpgSign', 'true'])
  human(repo.dir, ['config', 'gpg.program', '/nonexistent/gpg'])
  const home = tmp()
  writeFileSync(join(home, '.gitconfig'), '[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = /nonexistent/gpg\n')
  const git = createGit({ repo: repo.dir, env: { ...process.env, HOME: home } })
  const tree = await git.treeOf(repo.head)
  const commit = await git.commitTree({ tree, parents: [repo.head], message: 'unsigned' })
  assert.equal(human(repo.dir, ['cat-file', '-p', commit]).stdout.includes('gpgsig'), false)
  // The scratch repository's own commit goes through `git commit`; the global gpgsign must not reach it.
  const scratch = join(tmp(), 'scratch')
  await git.materialize({ commit, dir: scratch })
  assert.equal(human(scratch, ['rev-list', '--count', 'HEAD']).stdout, '1')
})

test('exclude files outside the repository are ignored: the global one and a configured core.excludesFile', async () => {
  const repo = makeRepo()
  const home = tmp()
  const globalIgnore = join(home, 'global ignore')
  writeFileSync(globalIgnore, '*.txt\n')
  writeFileSync(join(home, '.gitconfig'), `[core]\n\texcludesFile = ${globalIgnore}\n`)
  mkdirSync(join(home, '.config', 'git'), { recursive: true })
  writeFileSync(join(home, '.config', 'git', 'ignore'), '*.md\n')
  const localIgnore = join(home, 'local ignore')
  writeFileSync(localIgnore, '*.log\n')
  human(repo.dir, ['config', 'core.excludesFile', localIgnore])

  const git = createGit({ repo: repo.dir, env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config') } })
  const work = join(tmp(), 'work')
  await git.materialize({ commit: repo.head, dir: work })
  write(work, 'notes.txt', 'n\n')
  write(work, 'readme.md', 'r\n')
  write(work, 'build.log', 'l\n')
  const snap = await git.snapshot({ dir: work, parent: repo.head })
  const added = (await git.diffTree(repo.head, snap.commit)).map((change) => change.path).sort()
  assert.deepEqual(added, ['build.log', 'notes.txt', 'readme.md'])
})

test('a configured core.fsmonitor program is never started', async () => {
  const repo = makeRepo()
  const marker = join(tmp(), 'fsmonitor ran')
  const program = join(tmp(), 'fsmonitor.sh')
  writeFileSync(program, `#!/bin/sh\necho ran >> "${marker}"\nexit 1\n`)
  chmodSync(program, 0o755)
  human(repo.dir, ['config', 'core.fsmonitor', program])
  const git = createGit({ repo: repo.dir })
  const work = join(tmp(), 'work')
  await git.materialize({ commit: repo.head, dir: work })
  write(work, 'src/a.txt', 'changed\n')
  await git.snapshot({ dir: work, parent: repo.head })
  await git.hashDirectory({ dir: work, base: repo.head })
  await git.changedFileSizes({ dir: work, base: repo.head })
  assert.ok(!existsSync(marker))
  assert.ok(gitArgs(['status']).includes('core.fsmonitor=false'))
})

test('every command has a timeout through the executor: a git that hangs is killed and reported, not waited for', async () => {
  const repo = makeRepo()
  const slow = join(tmp(), 'slow git')
  writeFileSync(slow, '#!/bin/sh\nsleep 30\n')
  chmodSync(slow, 0o755)
  const started = Date.now()
  const result = await runGit({ args: ['rev-parse', 'HEAD'], cwd: repo.dir, gitBin: slow, timeoutSec: 0.3 })
  assert.equal(result.state, 'undetermined')
  assert.equal(result.reason, 'timeout')
  assert.equal(result.timedOut, true)
  assert.deepEqual(result.args, ['rev-parse', 'HEAD'])

  const git = createGit({ repo: repo.dir, gitBin: slow, timeoutSec: 0.3 })
  await assert.rejects(git.resolveCommit('main'), (error) => {
    assert.ok(error instanceof RatchetError)
    assert.equal(error.code, 'E_GIT')
    assert.equal(error.details.timedOut, true)
    assert.equal(error.details.state, 'undetermined')
    assert.equal(exitCodeFor(error), 1)
    return true
  })
  assert.ok(Date.now() - started < 15_000, 'the hanging git was not waited for')
})

test('run is tri-state and never throws for a git failure; ok throws E_GIT', async () => {
  const repo = makeRepo()
  const git = createGit({ repo: repo.dir })
  const pass = await git.run(['rev-parse', '--verify', 'main'])
  assert.equal(pass.state, 'pass')
  assert.equal(pass.stdout.trim(), repo.head)
  const no = await git.run(['rev-parse', '--verify', '--quiet', 'refs/heads/absent'])
  assert.equal(no.state, 'fail')
  assert.equal(no.exitCode, 1)
  const fatal = await git.run(['cat-file', 'blob', 'not-an-object'])
  assert.equal(fatal.state, 'undetermined', 'a fatal git error is undetermined, never a plain failure')
  assert.equal(fatal.exitCode, 128)
  await assert.rejects(git.ok(['cat-file', 'blob', 'not-an-object']), (error) => {
    assert.equal(error.code, 'E_GIT')
    assert.equal(error.details.exitCode, 128)
    assert.deepEqual(error.details.args, ['cat-file', 'blob', 'not-an-object'])
    assert.match(error.message, /cat-file/)
    return true
  })
  const missing = await runGit({ args: ['--version'], gitBin: join(tmp(), 'no such git') })
  assert.equal(missing.state, 'undetermined')
  assert.equal(missing.reason, 'spawn')
})

test('a directory that is not a git repository is a clear error', async () => {
  const dir = tmp()
  const git = createGit({ repo: dir })
  await assert.rejects(git.resolveCommit('HEAD'), isError('E_GIT_NOT_A_REPOSITORY'))
  await assert.rejects(createGit({ repo: join(dir, 'absent') }).info(), isError('E_GIT_NOT_A_REPOSITORY'))
  assert.throws(() => createGit({ repo: 'relative/path' }), TypeError)
  assert.equal(await findRepository(dir), null)
  assert.equal(await findRepository(join(dir, 'absent')), null)
})

test('findRepository names the working tree root from any directory inside it', async () => {
  const repo = makeRepo()
  const found = await findRepository(join(repo.dir, 'src'))
  assert.equal(realpathSync(found.topLevel), repo.dir)
  assert.equal(realpathSync(found.gitDir), join(repo.dir, '.git'))
  assert.equal(found.bare, false)
  const bare = join(tmp(), 'bare repo.git')
  await initRepository({ dir: bare, bare: true })
  const foundBare = await findRepository(bare)
  assert.equal(foundBare.bare, true)
  assert.equal(realpathSync(foundBare.topLevel), bare)
})

test('git version: parsing, the 2.40 minimum, and a git that is too old or missing', async () => {
  assert.deepEqual([...MIN_GIT_VERSION], [2, 40, 0])
  assert.deepEqual(parseGitVersion('git version 2.54.0 (Apple Git-157)'), [2, 54, 0])
  assert.deepEqual(parseGitVersion('git version 2.40.1'), [2, 40, 1])
  assert.deepEqual(parseGitVersion('git version 2.43.GIT'), [2, 43, 0])
  assert.deepEqual(parseGitVersion('git version 2.47.1.windows.2'), [2, 47, 1])
  assert.equal(parseGitVersion('zsh: command not found'), null)

  const real = await checkGitVersion()
  assert.equal(real.ok, true, real.detail)
  assert.match(real.version, /^\d+\.\d+\.\d+$/)
  assert.equal(real.required, '2.40')
  assert.equal(await assertGitVersion(), real.version)

  const fake = (text) => {
    const file = join(tmp(), 'fake git')
    writeFileSync(file, `#!/bin/sh\necho "${text}"\n`)
    chmodSync(file, 0o755)
    return file
  }
  const old = await checkGitVersion({ gitBin: fake('git version 2.39.5') })
  assert.equal(old.ok, false)
  assert.equal(old.version, '2.39.5')
  assert.match(old.detail, /2\.39\.5.*too old.*2\.40/)
  assert.equal((await checkGitVersion({ gitBin: fake('git version 2.40.0') })).ok, true)
  assert.equal((await checkGitVersion({ gitBin: fake('git version 3.0.0') })).ok, true)
  assert.equal((await checkGitVersion({ gitBin: fake('something else') })).ok, false)
  await assert.rejects(assertGitVersion({ gitBin: fake('git version 2.30.0') }), (error) => {
    assert.equal(error.code, 'E_PRECONDITION_GIT_VERSION')
    assert.equal(exitCodeFor(error), 3)
    return true
  })
  const gone = await checkGitVersion({ gitBin: join(tmp(), 'absent git') })
  assert.equal(gone.ok, false)
  assert.equal(gone.version, null)

  const repo = makeRepo()
  assert.equal((await createGit({ repo: repo.dir }).checkVersion()).ok, true)
})

// ---------------------------------------------------------------------------------------------
// Refs
// ---------------------------------------------------------------------------------------------

test('resolving commits, refs and trees; a missing one is null, not an error', async () => {
  const repo = makeRepo()
  const git = createGit({ repo: repo.dir })
  assert.equal(await git.resolveCommit('main'), repo.head)
  assert.equal(await git.resolveCommit(repo.head), repo.head)
  assert.equal(await git.resolveCommit('no-such-branch'), null)
  assert.equal(await git.resolveCommit('0123456789012345678901234567890123456789'), null)
  assert.equal(await git.resolveRef('refs/heads/main'), repo.head)
  assert.equal(await git.resolveRef('refs/heads/ratchet/integration'), null)
  const tree = human(repo.dir, ['rev-parse', 'HEAD^{tree}']).stdout
  assert.equal(await git.treeOf('main'), tree)
  assert.equal(await git.treeOf(tree), tree)
  assert.equal(await git.treeOf('nope'), null)
  assert.equal(await git.objectExists(repo.head), true)
  assert.equal(await git.objectExists('0123456789012345678901234567890123456789'), false)
  assert.equal(await git.emptyTree(), '4b825dc642cb6eb9a060e54bf8d69288fbee4904')
  for (const notARevision of ['--all', '-h', '', 'two\nlines']) {
    assert.equal(await git.resolveCommit(notARevision), null, `${JSON.stringify(notARevision)} names no commit and never reaches git as an option`)
    assert.equal(await git.treeOf(notARevision), null)
  }
  await assert.rejects(git.resolveCommit(null), TypeError)
  await assert.rejects(git.resolveRef('main'), TypeError, 'resolveRef wants a full ref name')
  const info = await git.info()
  assert.equal(realpathSync(info.gitDir), join(repo.dir, '.git'))
  assert.equal(info.bare, false)
  assert.equal(info.objectFormat, 'sha1')
  assert.equal(realpathSync(dirname(await git.gitPath('info/exclude'))), join(repo.dir, '.git', 'info'))
})

test('ancestor test and merge base', async () => {
  const repo = makeRepo()
  write(repo.dir, 'src/b.txt', 'b\n')
  const second = commitAll(repo.dir, 'second')
  human(repo.dir, ['checkout', '-q', '-b', 'side', repo.head])
  write(repo.dir, 'src/c.txt', 'c\n')
  const side = commitAll(repo.dir, 'side')
  human(repo.dir, ['checkout', '-q', 'main'])
  const git = createGit({ repo: repo.dir })
  assert.equal(await git.isAncestor(repo.head, second), true)
  assert.equal(await git.isAncestor(second, repo.head), false)
  assert.equal(await git.isAncestor(second, second), true, 'a commit is its own ancestor')
  assert.equal(await git.isAncestor(side, second), false)
  assert.equal(await git.mergeBase(side, second), repo.head)
  await assert.rejects(git.isAncestor('0123456789012345678901234567890123456789', second), isError('E_GIT'), 'a missing commit is a failure, not "no"')
})

test('listRefs can filter exactly the commits reachable from a green tip', async () => {
  const repo = makeRepo()
  const git = createGit({ repo: repo.dir })
  write(repo.dir, 'src/b.txt', 'second')
  const tip = commitAll(repo.dir, 'second')
  await git.updateRef('refs/heads/ratchet/task/T1', repo.head)
  await git.updateRef('refs/heads/ratchet/task/T2', tip)
  const prefix = 'refs/heads/ratchet/task/'
  assert.deepEqual((await git.listRefs(prefix, { merged: repo.head })).map((r) => r.sha), [repo.head])
  assert.deepEqual((await git.listRefs(prefix, { merged: tip })).map((r) => r.sha), [repo.head, tip])
  assert.deepEqual((await git.listRefs(prefix, { unmerged: repo.head })).map((r) => r.sha), [tip])
  assert.deepEqual(await git.listRefs(prefix, { unmerged: tip }), [])
  await assert.rejects(git.listRefs(prefix, { merged: tip, unmerged: tip }), TypeError)
  await assert.rejects(git.listRefs(prefix, { merged: '--all' }), TypeError)
  await assert.rejects(git.listRefs(prefix, { unmerged: '--all' }), TypeError)
})

test('listRefs lists the refs under a prefix, sorted, and nothing else', async () => {
  const repo = makeRepo()
  const git = createGit({ repo: repo.dir })
  for (const name of ['ratchet/wip/T2-a1', 'ratchet/wip/T1-a2', 'ratchet/wip/T1-a1', 'ratchet/task/T1', 'ratchet/integration']) {
    assert.deepEqual(await git.updateRef(`refs/heads/${name}`, repo.head, null), { ok: true })
  }
  assert.deepEqual((await git.listRefs('refs/heads/ratchet/wip/')).map((r) => r.ref), [
    'refs/heads/ratchet/wip/T1-a1', 'refs/heads/ratchet/wip/T1-a2', 'refs/heads/ratchet/wip/T2-a1',
  ])
  assert.deepEqual(await git.listRefs('refs/heads/ratchet/task/'), [{ ref: 'refs/heads/ratchet/task/T1', sha: repo.head }])
  assert.deepEqual((await git.listRefs('refs/heads/ratchet/wip/T1-')).map((r) => r.ref), ['refs/heads/ratchet/wip/T1-a1', 'refs/heads/ratchet/wip/T1-a2'])
  assert.equal((await git.listRefs('refs/heads/ratchet/')).length, 5)
  assert.deepEqual(await git.listRefs('refs/heads/ratchet/contract/'), [])
  await assert.rejects(git.listRefs('ratchet/'), TypeError)
})

test('updateRef is a compare-and-swap: it moves the ref only from the expected value', async () => {
  const repo = makeRepo()
  write(repo.dir, 'src/b.txt', 'b\n')
  const second = commitAll(repo.dir, 'second')
  const git = createGit({ repo: repo.dir })
  const ref = 'refs/heads/ratchet/integration'

  assert.deepEqual(await git.updateRef(ref, repo.head, null), { ok: true }, 'create: the ref must not exist')
  assert.deepEqual(await git.updateRef(ref, second, null), { ok: false, actual: repo.head }, 'create again: refused, the ref exists')
  assert.equal(await git.resolveRef(ref), repo.head)

  assert.deepEqual(await git.updateRef(ref, second, second), { ok: false, actual: repo.head }, 'wrong expected value: refused')
  assert.equal(await git.resolveRef(ref), repo.head)
  assert.deepEqual(await git.updateRef(ref, second, repo.head), { ok: true })
  assert.equal(await git.resolveRef(ref), second)
  assert.deepEqual(await git.updateRef('refs/heads/ratchet/task/T1', second, repo.head), { ok: false, actual: null }, 'expected a value, the ref does not exist')

  // A failure that is not a lost race is an error, never reported as "moved".
  await assert.rejects(git.updateRef(ref, '0123456789012345678901234567890123456789', second), isError('E_GIT'))
  assert.equal(await git.resolveRef(ref), second)
  await assert.rejects(git.updateRef(ref, 'main', second), TypeError, 'values are full object ids')
})

test('refs outside refs/heads/ratchet/ are never written or deleted', async () => {
  const repo = makeRepo()
  write(repo.dir, 'src/b.txt', 'b\n')
  const second = commitAll(repo.dir, 'second')
  const git = createGit({ repo: repo.dir })
  for (const ref of ['refs/heads/main', 'refs/heads/feature', 'refs/tags/v1', 'refs/heads/ratchet', 'refs/heads/ratchet/', 'refs/heads/ratchetx/y', 'HEAD', 'refs/heads/ratchet/../main', 'refs/heads/ratchet/a b', 'refs/heads/ratchet/x.lock']) {
    await assert.rejects(git.updateRef(ref, repo.head, second), isError('E_GIT_REF_FORBIDDEN'), `updateRef ${ref}`)
    await assert.rejects(git.deleteRef(ref, second), isError('E_GIT_REF_FORBIDDEN'), `deleteRef ${ref}`)
  }
  assert.equal(human(repo.dir, ['rev-parse', 'main']).stdout, second)
})

test('a refusing confirm hook stops ref updates and deletions before git is asked; reading is unaffected', async () => {
  const repo = makeRepo()
  write(repo.dir, 'src/b.txt', 'b\n')
  const second = commitAll(repo.dir, 'second')
  let lockLost = false
  const git = createGit({
    repo: repo.dir,
    confirm: () => {
      if (lockLost) throw new RatchetError('E_LOCK_LOST', 'the lock is gone')
    },
  })
  const ref = 'refs/heads/ratchet/integration'
  assert.deepEqual(await git.updateRef(ref, repo.head, null), { ok: true })
  lockLost = true
  await assert.rejects(git.updateRef(ref, second, repo.head), isError('E_LOCK_LOST'))
  await assert.rejects(git.updateRef('refs/heads/ratchet/task/T1', second, null), isError('E_LOCK_LOST'))
  await assert.rejects(git.deleteRef(ref, repo.head), isError('E_LOCK_LOST'))
  await assert.rejects(git.deleteRef(ref), isError('E_LOCK_LOST'))
  assert.equal(await git.resolveRef(ref), repo.head, 'the ref did not move')
  assert.equal(await git.resolveRef('refs/heads/ratchet/task/T1'), null)
  assert.equal(await git.isAncestor(repo.head, second), true)
  assert.deepEqual(await git.deleteRef('refs/heads/ratchet/absent'), { ok: true, existed: false }, 'nothing to delete: nothing to confirm')
})

test('deleteRef: conditional on the expected value, idempotent for a missing ref', async () => {
  const repo = makeRepo()
  write(repo.dir, 'src/b.txt', 'b\n')
  const second = commitAll(repo.dir, 'second')
  const git = createGit({ repo: repo.dir })
  const ref = 'refs/heads/ratchet/wip/T1-a1'
  await git.updateRef(ref, repo.head, null)
  assert.deepEqual(await git.deleteRef(ref, second), { ok: false, actual: repo.head })
  assert.equal(await git.resolveRef(ref), repo.head)
  assert.deepEqual(await git.deleteRef(ref, repo.head), { ok: true, existed: true })
  assert.equal(await git.resolveRef(ref), null)
  assert.deepEqual(await git.deleteRef(ref, repo.head), { ok: true, existed: false })
  await git.updateRef(ref, second, null)
  assert.deepEqual(await git.deleteRef(ref), { ok: true, existed: true }, 'without an expected value the delete is unconditional')
  assert.deepEqual(await git.deleteRef(ref), { ok: true, existed: false })
})

test('a branch checked out in any worktree is detected', async () => {
  const repo = makeRepo()
  const git = createGit({ repo: repo.dir })
  await git.updateRef('refs/heads/ratchet/integration', repo.head, null)
  assert.equal(await git.isBranchCheckedOut('main'), true)
  assert.deepEqual((await git.branchCheckouts('refs/heads/main')).map((p) => realpathSync(p)), [repo.dir])
  assert.equal(await git.isBranchCheckedOut('ratchet/integration'), false)

  const linked = join(tmp(), 'linked worktree')
  human(repo.dir, ['worktree', 'add', '-q', linked, 'ratchet/integration'])
  assert.equal(await git.isBranchCheckedOut('ratchet/integration'), true)
  assert.deepEqual((await git.branchCheckouts('ratchet/integration')).map((p) => realpathSync(p)), [realpathSync(linked)])

  human(linked, ['checkout', '-q', '--detach'])
  assert.equal(await git.isBranchCheckedOut('ratchet/integration'), false, 'a detached worktree does not hold the branch')
})

// ---------------------------------------------------------------------------------------------
// Trees, diffs, commits
// ---------------------------------------------------------------------------------------------

test('listTree, readFile and readBlob read a commit without a checkout', async () => {
  const repo = makeRepo({ 'src/a.txt': 'alpha\n', 'src/deep/b with space.txt': 'beta\n', 'top.txt': 'top\n' })
  const git = createGit({ repo: repo.dir })
  const all = await git.listTree(repo.head)
  assert.deepEqual(all.map((e) => e.path), ['src/a.txt', 'src/deep/b with space.txt', 'top.txt'])
  assert.deepEqual(all.map((e) => [e.mode, e.type, e.size]), [['100644', 'blob', 6], ['100644', 'blob', 5], ['100644', 'blob', 4]])
  assert.deepEqual((await git.listTree(repo.head, { paths: ['src/deep'] })).map((e) => e.path), ['src/deep/b with space.txt'])
  assert.deepEqual((await git.listTree(repo.head, { paths: ['src/a.txt', 'absent'] })).map((e) => e.path), ['src/a.txt'])
  assert.deepEqual(await git.listTree(repo.head, { paths: [] }), [])
  assert.deepEqual((await git.listTree(repo.head, { recursive: false })).map((e) => [e.path, e.type]), [['src', 'tree'], ['top.txt', 'blob']])

  const file = await git.readFile(repo.head, 'src/deep/b with space.txt')
  assert.equal(file.data.toString(), 'beta\n')
  assert.equal(file.mode, '100644')
  assert.equal(file.truncated, false)
  assert.equal(await git.readFile(repo.head, 'src/absent.txt'), null)
  assert.equal(await git.readFile(repo.head, 'src/a'), null, 'a name prefix is not the file')
  assert.equal((await git.readFile(repo.head, 'src')).type, 'tree')
  const cut = await git.readFile(repo.head, 'src/a.txt', { maxBytes: 3 })
  assert.equal(cut.truncated, true)
  assert.equal(cut.data.toString(), 'alp')
  assert.equal((await git.readBlob(file.sha)).data.toString(), 'beta\n')
  for (const bad of ['/abs', '../up', 'a//b', 'a/./b', '', '.git/config', 'sub/.git/x']) {
    await assert.rejects(git.readFile(repo.head, bad), isError('E_GIT_PATH'), `path ${JSON.stringify(bad)}`)
  }
})

test('diffTree lists changed paths with modes and without rename detection; numstat counts lines', async () => {
  const repo = makeRepo({ 'keep.txt': 'same\n', 'mod.txt': '1\n2\n3\n', 'gone.txt': 'bye\n', 'moved.txt': 'identical content that would be a rename\n', 'run.sh': '#!/bin/sh\n' })
  write(repo.dir, 'mod.txt', '1\ntwo\n3\n4\n')
  rmSync(join(repo.dir, 'gone.txt'))
  rmSync(join(repo.dir, 'moved.txt'))
  write(repo.dir, 'renamed.txt', 'identical content that would be a rename\n')
  write(repo.dir, 'bin.dat', Buffer.from([0, 1, 2, 3, 0, 255]))
  chmodSync(join(repo.dir, 'run.sh'), 0o755)
  const second = commitAll(repo.dir, 'second')
  const git = createGit({ repo: repo.dir })

  const changes = await git.diffTree(repo.head, second)
  assert.deepEqual(changes.map((c) => [c.path, c.status, c.oldMode, c.newMode]), [
    ['bin.dat', 'A', '000000', '100644'],
    ['gone.txt', 'D', '100644', '000000'],
    ['mod.txt', 'M', '100644', '100644'],
    ['moved.txt', 'D', '100644', '000000'],
    ['renamed.txt', 'A', '000000', '100644'],
    ['run.sh', 'M', '100644', '100755'],
  ])
  const mod = changes.find((c) => c.path === 'mod.txt')
  assert.equal(mod.oldSha, human(repo.dir, ['rev-parse', `${repo.head}:mod.txt`]).stdout)
  assert.equal(mod.newSha, human(repo.dir, ['rev-parse', `${second}:mod.txt`]).stdout)
  assert.match(changes.find((c) => c.path === 'gone.txt').newSha, /^0{40}$/)
  assert.deepEqual(await git.diffTree(second, second), [])

  const stat = await git.numstat(repo.head, second)
  const byPath = Object.fromEntries(stat.files.map((f) => [f.path, f]))
  assert.deepEqual(byPath['mod.txt'], { path: 'mod.txt', added: 2, deleted: 1, binary: false })
  assert.deepEqual(byPath['bin.dat'], { path: 'bin.dat', added: 0, deleted: 0, binary: true })
  assert.deepEqual(byPath['gone.txt'], { path: 'gone.txt', added: 0, deleted: 1, binary: false })
  assert.equal(stat.added, 2 + 1)
  assert.equal(stat.deleted, 1 + 1 + 1)

  const { patch, truncated } = await git.diffPatch(repo.head, second)
  assert.equal(truncated, false)
  assert.match(patch, /^diff --git a\/mod\.txt b\/mod\.txt$/m)
  assert.match(patch, /^\+two$/m)
  assert.match(patch, /^deleted file mode 100644$/m)
  const cut = await git.diffPatch(repo.head, second, { maxBytes: 64 })
  assert.equal(cut.truncated, true)
  assert.equal(Buffer.byteLength(cut.patch), 64)
})

test('symlinks (with their targets) and gitlinks are visible in a tree', async () => {
  const repo = makeRepo({ 'real.txt': 'real\n' })
  symlinkSync('real.txt', join(repo.dir, 'inside-link'))
  symlinkSync('/etc/passwd', join(repo.dir, 'absolute-link'))
  mkdirSync(join(repo.dir, 'dir'))
  symlinkSync('../../outside', join(repo.dir, 'dir', 'escaping-link'))
  const nested = join(repo.dir, 'vendor', 'lib')
  mkdirSync(nested, { recursive: true })
  human(nested, ['init', '-q', '-b', 'main'])
  write(nested, 'lib.txt', 'lib\n')
  const nestedHead = commitAll(nested, 'nested')
  const second = commitAll(repo.dir, 'links')
  const git = createGit({ repo: repo.dir })

  const links = await git.inspectLinks(second)
  assert.deepEqual(links.symlinks.map((l) => [l.path, l.target]), [
    ['absolute-link', '/etc/passwd'], ['dir/escaping-link', '../../outside'], ['inside-link', 'real.txt'],
  ])
  assert.deepEqual(links.gitlinks, [{ path: 'vendor/lib', sha: nestedHead }])
  assert.deepEqual((await git.inspectLinks(second, ['dir'])).symlinks.map((l) => l.path), ['dir/escaping-link'])
  assert.deepEqual(await git.inspectLinks(repo.head), { symlinks: [], gitlinks: [] })

  const changes = await git.diffTree(repo.head, second)
  assert.equal(changes.find((c) => c.path === 'inside-link').newMode, '120000')
  assert.equal(changes.find((c) => c.path === 'vendor/lib').newMode, '160000')
  const link = await git.readFile(second, 'absolute-link')
  assert.equal(link.mode, '120000')
  assert.equal(link.data.toString(), '/etc/passwd')
})

test('buildCommit: a base tree plus files taken from another commit, paths removed and new files, through a temporary index', async () => {
  const repo = makeRepo({ 'src/a.txt': 'alpha\n', 'src/keep.txt': 'keep\n', 'test/t1.txt': 'one\n', 'old/x.txt': 'x\n', 'old/y.txt': 'y\n' })
  human(repo.dir, ['checkout', '-q', '-b', 'contract'])
  write(repo.dir, 'test/new.test.txt', 'the contract\n')
  write(repo.dir, 'test/sub/more.test.txt', 'more\n')
  write(repo.dir, 'src/a.txt', 'alpha changed on the contract branch\n')
  const contract = commitAll(repo.dir, 'contract files')
  human(repo.dir, ['checkout', '-q', 'main'])
  const before = fingerprint(repo.dir)
  const git = createGit({ repo: repo.dir })

  const built = await git.buildCommit({
    base: repo.head,
    parents: [repo.head],
    take: [{ from: contract, paths: ['test/new.test.txt', 'test/sub'] }],
    remove: ['old', 'src/keep.txt'],
    files: { 'notes/n.txt': 'note\n', 'bin/run': { content: '#!/bin/sh\n', mode: '100755' } },
    message: 'contract base',
  })
  assert.equal(human(repo.dir, ['rev-parse', `${built.commit}^`]).stdout, repo.head, 'the parent is the one given')
  assert.equal(human(repo.dir, ['rev-parse', `${built.commit}^{tree}`]).stdout, built.tree)
  assert.equal(human(repo.dir, ['show', '-s', '--format=%s', built.commit]).stdout, 'contract base')
  const entries = Object.fromEntries((await git.listTree(built.commit)).map((e) => [e.path, e.mode]))
  assert.deepEqual(entries, {
    'bin/run': '100755',
    'notes/n.txt': '100644',
    'src/a.txt': '100644',
    'test/new.test.txt': '100644',
    'test/sub/more.test.txt': '100644',
    'test/t1.txt': '100644',
  })
  assert.equal((await git.readFile(built.commit, 'src/a.txt')).data.toString(), 'alpha\n', 'paths not taken keep the base content')
  assert.equal((await git.readFile(built.commit, 'test/new.test.txt')).data.toString(), 'the contract\n')
  assert.equal((await git.readFile(built.commit, 'notes/n.txt')).data.toString(), 'note\n')

  // "take" sets a path to exactly its state in the source: here the source has no such path, so it goes.
  const restored = await git.buildCommit({ base: built.commit, parents: [repo.head], take: [{ from: repo.head, paths: ['test', 'notes', 'old/x.txt'] }] })
  const after = (await git.listTree(restored.commit)).map((e) => e.path)
  assert.deepEqual(after, ['bin/run', 'old/x.txt', 'src/a.txt', 'test/t1.txt'])

  // Nothing changed: same tree as the base.
  const same = await git.buildCommit({ base: repo.head, parents: [repo.head] })
  assert.equal(same.tree, await git.treeOf(repo.head))
  // No base: only the given files, and no parent.
  const orphan = await git.buildCommit({ files: { 'only.txt': 'only\n' }, message: 'fixture' })
  assert.deepEqual((await git.listTree(orphan.commit)).map((e) => e.path), ['only.txt'])
  assert.equal(human(repo.dir, ['rev-list', '--count', orphan.commit]).stdout, '1')

  assert.deepEqual(fingerprint(repo.dir), before, 'the user\'s index, working tree, HEAD and branches are untouched')
  await assert.rejects(git.buildCommit({ base: 'no-such', parents: [] }), isError('E_GIT_NOT_FOUND'))
  await assert.rejects(git.buildCommit({ base: repo.head, files: { '../escape': 'x' } }), isError('E_GIT_PATH'))
})

test('buildCommit replaces a file by a directory and a directory by a file', async () => {
  const repo = makeRepo({ 'test': 'a file named test\n', 'lib/inner.txt': 'inner\n' })
  human(repo.dir, ['checkout', '-q', '-b', 'other'])
  rmSync(join(repo.dir, 'test'))
  write(repo.dir, 'test/case.txt', 'case\n')
  rmSync(join(repo.dir, 'lib'), { recursive: true })
  write(repo.dir, 'lib', 'now a file\n')
  const other = commitAll(repo.dir, 'swapped')
  human(repo.dir, ['checkout', '-q', 'main'])
  const git = createGit({ repo: repo.dir })
  const built = await git.buildCommit({ base: repo.head, parents: [repo.head], take: [{ from: other, paths: ['test', 'lib'] }] })
  assert.equal(built.tree, await git.treeOf(other))
  const back = await git.buildCommit({ base: other, parents: [other], take: [{ from: repo.head, paths: ['test', 'lib'] }] })
  assert.equal(back.tree, await git.treeOf(repo.head))
})

test('more paths than fit on one command line are handed to git in batches, with the same result', async () => {
  const files = {}
  for (let n = 0; n < 700; n++) {
    const group = String(n % 20).padStart(2, '0')
    files[`data/group-${group}/${'a-rather-long-directory-name-that-fills-the-command-line/'.repeat(2)}file-${String(n).padStart(5, '0')}.txt`] = `${n}\n`
  }
  const repo = makeRepo(files)
  const git = createGit({ repo: repo.dir })
  const paths = Object.keys(files)
  assert.ok(paths.join(' ').length > 90_000, 'more than fits in one batch')
  const listed = await git.listTree(repo.head, { paths })
  assert.deepEqual(listed.map((entry) => entry.path), [...paths].sort())
  const rebuilt = await git.buildCommit({ parents: [], take: [{ from: repo.head, paths }] })
  assert.equal(rebuilt.tree, await git.treeOf(repo.head))
  const emptied = await git.buildCommit({ base: repo.head, parents: [repo.head], remove: paths })
  assert.equal(emptied.tree, await git.emptyTree())
})

test('commitTree creates a commit of a tree with the given parents and message', async () => {
  const repo = makeRepo()
  write(repo.dir, 'src/b.txt', 'b\n')
  const second = commitAll(repo.dir, 'second')
  const git = createGit({ repo: repo.dir })
  const tree = await git.treeOf(second)
  const merge = await git.commitTree({ tree, parents: [repo.head, second], message: 'two parents\n\nbody line' })
  assert.equal(human(repo.dir, ['show', '-s', '--format=%P', merge]).stdout, `${repo.head} ${second}`)
  assert.equal(human(repo.dir, ['show', '-s', '--format=%B', merge]).stdout.trim(), 'two parents\n\nbody line')
  const root = await git.commitTree({ tree, message: 'root' })
  assert.equal(human(repo.dir, ['show', '-s', '--format=%P', root]).stdout, '')
  await assert.rejects(git.commitTree({ tree: 'main', message: 'x' }), TypeError)
  await assert.rejects(git.commitTree({ tree, message: '  ' }), TypeError)
})

test('mergeTree: a clean three-way merge gives a tree; a content conflict is a result; anything else is an error', async () => {
  const repo = makeRepo({ 'f.txt': 'a\nb\nc\n', 'g.txt': 'g\n' })
  const branch = (name, edit) => {
    human(repo.dir, ['checkout', '-q', '-b', name, repo.head])
    edit()
    const sha = commitAll(repo.dir, name)
    human(repo.dir, ['checkout', '-q', 'main'])
    return sha
  }
  const one = branch('one', () => write(repo.dir, 'f.txt', 'a\nONE\nc\n'))
  const two = branch('two', () => write(repo.dir, 'f.txt', 'a\nTWO\nc\n'))
  const three = branch('three', () => {
    write(repo.dir, 'g.txt', 'G\n')
    write(repo.dir, 'h.txt', 'h\n')
  })
  const before = fingerprint(repo.dir)
  const git = createGit({ repo: repo.dir })

  const clean = await git.mergeTree({ base: repo.head, ours: one, theirs: three })
  assert.equal(clean.conflict, false)
  const merged = await git.commitTree({ tree: clean.tree, parents: [one], message: 'replayed' })
  assert.equal((await git.readFile(merged, 'f.txt')).data.toString(), 'a\nONE\nc\n')
  assert.equal((await git.readFile(merged, 'g.txt')).data.toString(), 'G\n')
  assert.equal((await git.readFile(merged, 'h.txt')).data.toString(), 'h\n')
  assert.deepEqual((await git.mergeTree({ ours: one, theirs: three })).tree, clean.tree, 'without a base git computes the merge base')

  const conflict = await git.mergeTree({ base: repo.head, ours: one, theirs: two })
  assert.equal(conflict.conflict, true)
  assert.deepEqual(conflict.paths, ['f.txt'])
  assert.match(conflict.tree, /^[0-9a-f]{40}$/)
  assert.ok(conflict.messages.some((m) => /CONFLICT/.test(m.message) && m.paths.includes('f.txt')), JSON.stringify(conflict.messages))

  await assert.rejects(git.mergeTree({ base: repo.head, ours: one, theirs: 'no-such-commit' }), isError('E_GIT_NOT_FOUND'))
  // A git failure that is not a conflict is E_GIT (an infra outcome), never reported as a conflict.
  const broken = createGit({ repo: repo.dir, gitBin: (() => {
    const file = join(tmp(), 'failing git')
    writeFileSync(file, `#!/bin/sh\nfor a in "$@"; do if [ "$a" = merge-tree ]; then echo "fatal: disk on fire" >&2; exit 128; fi; done\nexec git "$@"\n`)
    chmodSync(file, 0o755)
    return file
  })() })
  await assert.rejects(broken.mergeTree({ base: repo.head, ours: one, theirs: two }), (error) => {
    assert.equal(error.code, 'E_GIT')
    assert.match(error.message, /disk on fire/)
    return true
  })
  assert.deepEqual(fingerprint(repo.dir), before)
})

// ---------------------------------------------------------------------------------------------
// Working directories: snapshot, hash, ignored paths, sizes
// ---------------------------------------------------------------------------------------------

test('snapshot: a directory becomes a commit with the given parent, .gitignore honoured, its own .git never read', async () => {
  const repo = makeRepo({ 'src/a.txt': 'alpha\n', 'src/b.txt': 'beta\n', '.gitignore': 'node_modules/\n*.log\ntracked-but-ignored.cfg\n', 'tracked-but-ignored.cfg': 'v1\n' })
  human(repo.dir, ['add', '-f', 'tracked-but-ignored.cfg'])
  const base = commitAll(repo.dir, 'with ignored file tracked')
  const before = fingerprint(repo.dir)
  const objectsBefore = looseObjects(repo.dir)
  const git = createGit({ repo: repo.dir })

  const work = join(tmp(), 'worker dir')
  await git.materialize({ commit: base, dir: work })
  // The worker's own repository says something else entirely; none of it may matter.
  human(work, ['config', 'core.excludesFile', join(work, 'evil-excludes')])
  writeFileSync(join(work, 'evil-excludes'), 'src/\n')
  write(work, '.git/info/exclude', '*.txt\n')
  human(work, ['checkout', '-q', '-b', 'worker-branch'])
  write(work, 'src/a.txt', 'alpha improved\n')
  rmSync(join(work, 'src', 'b.txt'))
  write(work, 'src/new file.txt', 'new\n')
  write(work, 'node_modules/dep/index.js', 'ignored\n')
  write(work, 'debug.log', 'ignored\n')
  write(work, 'tracked-but-ignored.cfg', 'v2\n')
  human(work, ['add', '-A'])
  human(work, ['commit', '-q', '-m', 'the worker committed something of its own'])
  write(work, 'src/after-commit.txt', 'still part of the directory\n')

  const snap = await git.snapshot({ dir: work, parent: base, message: 'candidate of T1' })
  assert.equal(snap.parent, base)
  assert.equal(snap.changed, true)
  assert.equal(human(repo.dir, ['rev-parse', `${snap.commit}^`]).stdout, base)
  assert.equal(human(repo.dir, ['rev-parse', `${snap.commit}^{tree}`]).stdout, snap.tree)
  assert.equal(human(repo.dir, ['show', '-s', '--format=%s|%an', snap.commit]).stdout, 'candidate of T1|ratchet')
  const changes = Object.fromEntries((await git.diffTree(base, snap.commit)).map((c) => [c.path, c.status]))
  assert.deepEqual(changes, {
    'evil-excludes': 'A',
    'src/a.txt': 'M',
    'src/after-commit.txt': 'A',
    'src/b.txt': 'D',
    'src/new file.txt': 'A',
    'tracked-but-ignored.cfg': 'M',
  })
  assert.equal((await git.readFile(snap.commit, 'tracked-but-ignored.cfg')).data.toString(), 'v2\n')
  assert.ok((await git.listTree(snap.commit)).every((entry) => entry.path !== '.git' && !entry.path.startsWith('.git/')), 'nothing of the directory\'s own .git is in the candidate')

  assert.ok(looseObjects(repo.dir) > objectsBefore, 'the candidate lives in the project\'s object store')
  assert.deepEqual(fingerprint(repo.dir), before, 'the user\'s index, working tree, HEAD and branches are untouched')
})

test('snapshot of an unchanged directory is the parent\'s tree', async () => {
  const repo = makeRepo({ 'a.txt': 'a\n', 'dir/b.txt': 'b\n', 'run.sh': '#!/bin/sh\n' })
  chmodSync(join(repo.dir, 'run.sh'), 0o755)
  symlinkSync('a.txt', join(repo.dir, 'link'))
  const base = commitAll(repo.dir, 'modes and links')
  const git = createGit({ repo: repo.dir })
  const work = join(tmp(), 'work')
  await git.materialize({ commit: base, dir: work })
  const snap = await git.snapshot({ dir: work, parent: base })
  assert.equal(snap.changed, false)
  assert.equal(snap.tree, await git.treeOf(base))
  assert.notEqual(snap.commit, base, 'it is still a new commit object')
  await assert.rejects(git.snapshot({ dir: join(work, 'absent'), parent: base }), isError('E_GIT_WORKDIR'))
  await assert.rejects(git.snapshot({ dir: work, parent: 'no-such' }), isError('E_GIT_NOT_FOUND'))
  await assert.rejects(git.snapshot({ dir: 'relative', parent: base }), TypeError)
})

test('RR-28 snapshot: a git-ignored file the worker force-added to its own index is taken from the directory; one it did not add is not', async () => {
  const repo = makeRepo({ 'src/a.txt': 'alpha\n', '.gitignore': '/evidence/*\n*.log\n' })
  const git = createGit({ repo: repo.dir })
  const work = join(tmp(), 'worker dir')
  await git.materialize({ commit: repo.head, dir: work })
  assert.equal((await git.snapshot({ dir: work, parent: repo.head })).forced.length, 0, 'a fresh directory has nothing force-added')

  write(work, 'evidence/perf/run.json', 'staged\n')
  write(work, 'evidence/perf/left.json', 'not added\n')
  write(work, 'debug.log', 'gone later\n')
  write(work, 'src/b.txt', 'beta\n')
  human(work, ['add', '-f', 'evidence/perf/run.json', 'debug.log'])
  write(work, 'evidence/perf/run.json', 'changed after staging\n')
  rmSync(join(work, 'debug.log'))

  const snap = await git.snapshot({ dir: work, parent: repo.head })
  assert.deepEqual(snap.forced, ['evidence/perf/run.json'], 'a force-added file that is no longer there is not taken')
  const changes = Object.fromEntries((await git.diffTree(repo.head, snap.commit)).map((c) => [c.path, c.status]))
  assert.deepEqual(changes, { 'evidence/perf/run.json': 'A', 'src/b.txt': 'A' })
  assert.equal((await git.readFile(snap.commit, 'evidence/perf/run.json')).data.toString(), 'changed after staging\n', 'the content is the directory\'s, not the worker\'s staged blob')

  const sizes = await git.changedFileSizes({ dir: work, base: repo.head })
  assert.deepEqual(sizes.files.map((file) => file.path), ['evidence/perf/run.json', 'src/b.txt'], 'the size limits see the force-added file too')

  assert.deepEqual(await git.listIgnored({ dir: work, base: snap.commit }), ['evidence/perf/left.json'], 'against the snapshot only what was left out is ignored')

  // An index git cannot read lists nothing; the rest of the snapshot is as before.
  writeFileSync(join(work, '.git', 'index'), 'not an index\n')
  const unreadable = await git.snapshot({ dir: work, parent: repo.head })
  assert.deepEqual(unreadable.forced, [])
  assert.deepEqual((await git.diffTree(repo.head, unreadable.commit)).map((c) => c.path), ['src/b.txt'])
  // A .git that is a link is not followed.
  rmSync(join(work, '.git'), { recursive: true, force: true })
  const other = join(tmp(), 'other')
  await git.materialize({ commit: repo.head, dir: other })
  write(other, 'evidence/x.json', 'x\n')
  human(other, ['add', '-f', 'evidence/x.json'])
  write(work, 'evidence/x.json', 'x\n')
  symlinkSync(join(other, '.git'), join(work, '.git'))
  assert.deepEqual((await git.snapshot({ dir: work, parent: repo.head })).forced, [])
})

test('snapshot records a nested repository as a gitlink, and reports one without a commit as E_GIT_EMBEDDED_REPO', async () => {
  const repo = makeRepo()
  const git = createGit({ repo: repo.dir })
  const work = join(tmp(), 'work')
  await git.materialize({ commit: repo.head, dir: work })
  mkdirSync(join(work, 'vendor', 'empty'), { recursive: true })
  human(join(work, 'vendor', 'empty'), ['init', '-q'])
  await assert.rejects(git.snapshot({ dir: work, parent: repo.head }), (error) => {
    assert.equal(error.code, 'E_GIT_EMBEDDED_REPO')
    assert.deepEqual(error.details.paths, ['vendor/empty'])
    return true
  })
  write(work, 'vendor/empty/file.txt', 'x\n')
  const nestedHead = commitAll(join(work, 'vendor', 'empty'), 'nested')
  const snap = await git.snapshot({ dir: work, parent: repo.head })
  const added = await git.diffTree(repo.head, snap.commit)
  assert.deepEqual(added.map((c) => [c.path, c.status, c.newMode, c.newSha]), [['vendor/empty', 'A', '160000', nestedHead]])
  assert.deepEqual((await git.inspectLinks(snap.commit)).gitlinks, [{ path: 'vendor/empty', sha: nestedHead }])
})

test('snapshot names a file it could not read instead of failing as a broken git', async () => {
  const repo = makeRepo()
  const git = createGit({ repo: repo.dir })
  const work = join(tmp(), 'work')
  await git.materialize({ commit: repo.head, dir: work })
  const secret = write(work, 'src/locked file.txt', 'cannot be read\n')
  chmodSync(secret, 0o000)
  try {
    if (process.getuid() === 0) {
      // Root reads everything: there is nothing git cannot read.
      assert.equal((await git.snapshot({ dir: work, parent: repo.head })).changed, true)
    } else {
      await assert.rejects(git.snapshot({ dir: work, parent: repo.head }), (error) => {
        assert.ok(error instanceof RatchetError)
        assert.equal(error.code, 'E_GIT_UNREADABLE')
        assert.deepEqual(error.details.paths, ['src/locked file.txt'])
        return true
      })
      // The stall monitor's hash must keep working whatever the worker leaves behind.
      assert.match(await git.hashDirectory({ dir: work, base: repo.head }), /^[0-9a-f]{40}$/)
    }
  } finally {
    chmodSync(secret, 0o644)
  }
})

test('hashDirectory is the tree hash of the content: stable, changed only by content, blind to ignored files, and writes nothing into the project', async () => {
  const repo = makeRepo({ 'src/a.txt': 'alpha\n', '.gitignore': 'build/\n' })
  const git = createGit({ repo: repo.dir })
  const work = join(tmp(), 'work')
  await git.materialize({ commit: repo.head, dir: work })
  const objectsBefore = looseObjects(repo.dir)
  const before = fingerprint(repo.dir)

  const clean = await git.hashDirectory({ dir: work, base: repo.head })
  assert.equal(clean, await git.treeOf(repo.head), 'an untouched scratch repository hashes to its commit\'s tree')
  assert.equal(await git.hashDirectory({ dir: work, base: repo.head }), clean)
  assert.equal(await git.hashDirectory({ dir: work }), clean, 'the base only seeds the index; the hash is of the content')

  const hasher = await git.openDirHasher({ dir: work, base: repo.head })
  try {
    assert.equal(await hasher.hash(), clean)
    write(work, 'build/out.bin', 'ignored output\n')
    assert.equal(await hasher.hash(), clean, 'ignored files do not change the hash')
    writeFileSync(join(work, 'src', 'a.txt'), 'alpha\n')
    assert.equal(await hasher.hash(), clean, 'rewriting the same content does not change the hash')
    write(work, 'src/a.txt', 'alpha!\n')
    const changed = await hasher.hash()
    assert.notEqual(changed, clean)
    write(work, 'src/new.txt', 'n\n')
    const more = await hasher.hash()
    assert.notEqual(more, changed)
    rmSync(join(work, 'src', 'new.txt'))
    assert.equal(await hasher.hash(), changed, 'the hash depends only on the content')
    write(work, 'src/a.txt', 'alpha\n')
    assert.equal(await hasher.hash(), clean)
  } finally {
    hasher.close()
  }
  await assert.rejects(hasher.hash(), /after close/)
  assert.equal(looseObjects(repo.dir), objectsBefore, 'no object was written into the project repository')
  assert.deepEqual(fingerprint(repo.dir), before)
})

test('listIgnored lists git-ignored paths with whole directories collapsed', async () => {
  const repo = makeRepo({ 'src/a.txt': 'a\n', '.gitignore': 'node_modules/\n*.log\n/dist/\n' })
  const git = createGit({ repo: repo.dir })
  const work = join(tmp(), 'work')
  await git.materialize({ commit: repo.head, dir: work })
  assert.deepEqual(await git.listIgnored({ dir: work, base: repo.head }), [])
  write(work, 'node_modules/a/index.js', '1\n')
  write(work, 'node_modules/b/index.js', '2\n')
  write(work, 'dist/bundle.js', '3\n')
  write(work, 'src/trace.log', '4\n')
  write(work, 'src/kept.txt', 'not ignored\n')
  assert.deepEqual(await git.listIgnored({ dir: work, base: repo.head }), ['dist/', 'node_modules/', 'src/trace.log'])
  assert.deepEqual(await git.listIgnored({ dir: work }), ['dist/', 'node_modules/', 'src/trace.log'])
})

test('changedFileSizes lists untracked and modified files with their sizes and stages nothing', async () => {
  const repo = makeRepo({ 'src/a.txt': 'alpha\n', 'src/b.txt': 'beta\n', 'src/c.txt': 'gamma\n', '.gitignore': 'tmp/\n' })
  const git = createGit({ repo: repo.dir })
  const work = join(tmp(), 'work')
  await git.materialize({ commit: repo.head, dir: work })
  assert.deepEqual(await git.changedFileSizes({ dir: work, base: repo.head }), { files: [], totalBytes: 0 })

  const objectsBefore = looseObjects(repo.dir)
  write(work, 'src/a.txt', 'x'.repeat(1000))
  write(work, 'big/new.bin', Buffer.alloc(5000, 7))
  write(work, 'tmp/huge.bin', Buffer.alloc(100000))
  rmSync(join(work, 'src', 'c.txt'))
  symlinkSync('src/a.txt', join(work, 'link'))
  const sizes = await git.changedFileSizes({ dir: work, base: repo.head })
  assert.deepEqual(sizes.files, [
    { path: 'big/new.bin', bytes: 5000, kind: 'file' },
    { path: 'link', bytes: lstatSync(join(work, 'link')).size, kind: 'symlink' },
    { path: 'src/a.txt', bytes: 1000, kind: 'file' },
  ])
  assert.equal(sizes.totalBytes, 6000 + lstatSync(join(work, 'link')).size)
  assert.equal(looseObjects(repo.dir), objectsBefore, 'nothing is staged: no object was written')
})

// ---------------------------------------------------------------------------------------------
// Scratch repositories (section 2)
// ---------------------------------------------------------------------------------------------

test('materialize: the files of the commit in a fresh directory with its own one-commit repository, no remotes, no hooks, no link to the project', async () => {
  const repo = makeRepo({
    'src/a.txt': 'alpha\n',
    'src/deep/dir/file with space.txt': 'spaced\n',
    'src/ünïcode.txt': 'unicode\n',
    'run.sh': '#!/bin/sh\necho hi\n',
    '.gitignore': '*.cfg\n',
    'empty.txt': '',
  })
  chmodSync(join(repo.dir, 'run.sh'), 0o755)
  symlinkSync('src/a.txt', join(repo.dir, 'link'))
  write(repo.dir, 'local.cfg', 'tracked although ignored\n')
  human(repo.dir, ['add', '-f', 'local.cfg'])
  const base = commitAll(repo.dir, 'fixture')
  write(repo.dir, 'src/later.txt', 'a later commit\n')
  const later = commitAll(repo.dir, 'later')
  human(repo.dir, ['remote', 'add', 'origin', 'https://example.invalid/project.git'])
  write(repo.dir, '.git/hooks/pre-commit', '#!/bin/sh\nexit 1\n')
  chmodSync(join(repo.dir, '.git/hooks/pre-commit'), 0o755)
  write(repo.dir, 'uncommitted.txt', 'in the user\'s working tree only\n')
  const before = fingerprint(repo.dir)
  const git = createGit({ repo: repo.dir })

  const dir = join(tmp(), 'scratch one')
  const made = await git.materialize({ commit: base, dir })
  assert.deepEqual(made, { dir, commit: base, tree: await git.treeOf(base) })

  // Exactly the files of the commit.
  assert.deepEqual(readdirSync(dir).sort(), ['.git', '.gitignore', 'empty.txt', 'link', 'local.cfg', 'run.sh', 'src'])
  assert.equal(readFileSync(join(dir, 'src/deep/dir/file with space.txt'), 'utf8'), 'spaced\n')
  assert.equal(readFileSync(join(dir, 'src/ünïcode.txt'), 'utf8'), 'unicode\n')
  assert.equal(readFileSync(join(dir, 'local.cfg'), 'utf8'), 'tracked although ignored\n')
  assert.equal(readFileSync(join(dir, 'empty.txt'), 'utf8'), '')
  assert.ok(!existsSync(join(dir, 'src/later.txt')), 'nothing from a later commit')
  assert.ok(!existsSync(join(dir, 'uncommitted.txt')), 'nothing from the user\'s working tree')
  assert.equal(statSync(join(dir, 'run.sh')).mode & 0o111, 0o111, 'the executable bit is kept')
  assert.equal(statSync(join(dir, 'src/a.txt')).mode & 0o111, 0)
  assert.ok(lstatSync(join(dir, 'link')).isSymbolicLink())
  assert.equal(readlinkSync(join(dir, 'link')), 'src/a.txt')

  // Its own repository: a directory, one commit, no history, no remotes, no hooks.
  assert.ok(lstatSync(join(dir, '.git')).isDirectory(), '.git is a directory, not a pointer to the project (not a linked worktree)')
  assert.equal(human(dir, ['rev-list', '--count', '--all']).stdout, '1')
  assert.equal(human(dir, ['show', '-s', '--format=%P|%an <%ae>', 'HEAD']).stdout, '|ratchet <ratchet@localhost>')
  assert.equal(human(dir, ['remote']).stdout, '')
  assert.equal(human(dir, ['status', '--porcelain', '--ignored']).stdout, '', 'the scratch repository is clean and nothing is left ignored or untracked')
  assert.deepEqual(
    human(dir, ['ls-files', '-z']).stdout.split('\0').filter(Boolean).map((name) => name.normalize('NFC')).sort(),
    ['.gitignore', 'empty.txt', 'link', 'local.cfg', 'run.sh', 'src/a.txt', 'src/deep/dir/file with space.txt', 'src/ünïcode.txt'].sort(),
  )
  const hooks = join(dir, '.git', 'hooks')
  assert.ok(!existsSync(hooks) || readdirSync(hooks).length === 0, 'no hooks')
  assert.ok(!existsSync(join(dir, '.git', 'objects', 'info', 'alternates')), 'it does not borrow the project\'s objects (not a clone)')
  assert.equal(human(dir, ['rev-parse', '--git-common-dir']).stdout, '.git')
  assert.equal(human(dir, ['cat-file', '-e', later], { allowFail: true }).code !== 0, true, 'the project\'s history is not reachable from it')
  assert.equal(human(dir, ['config', '--local', 'user.name']).stdout, 'ratchet')
  // An agent can commit in it without touching the project.
  write(dir, 'src/a.txt', 'changed by an agent\n')
  human(dir, ['commit', '-q', '-am', 'agent commit'])

  assert.deepEqual(fingerprint(repo.dir), before, 'the project is untouched: no worktree registered, no ref, index and files as before')
  assert.deepEqual(human(repo.dir, ['for-each-ref', 'refs/heads/ratchet/']).stdout, '')
})

test('materialize needs a fresh directory and an existing commit, and leaves nothing behind when it fails', async () => {
  const repo = makeRepo()
  const git = createGit({ repo: repo.dir })
  const parent = tmp()

  const occupied = join(parent, 'occupied')
  write(occupied, 'something.txt', 'here already\n')
  await assert.rejects(git.materialize({ commit: repo.head, dir: occupied }), isError('E_GIT_SCRATCH_EXISTS'))
  assert.deepEqual(readdirSync(occupied), ['something.txt'], 'an occupied directory is left alone')
  const file = join(parent, 'a file')
  writeFileSync(file, 'x')
  await assert.rejects(git.materialize({ commit: repo.head, dir: file }), isError('E_GIT_SCRATCH_EXISTS'))

  await assert.rejects(git.materialize({ commit: 'no-such-commit', dir: join(parent, 'never') }), isError('E_GIT_NOT_FOUND'))
  assert.ok(!existsSync(join(parent, 'never')))
  await assert.rejects(git.materialize({ commit: repo.head, dir: 'relative/dir' }), TypeError)

  // An empty existing directory is fresh enough.
  const empty = join(parent, 'empty dir')
  mkdirSync(empty)
  await git.materialize({ commit: repo.head, dir: empty })
  assert.ok(existsSync(join(empty, 'src/a.txt')))

  // A git failure midway removes the half-made directory.
  const failing = join(tmp(), 'failing git')
  writeFileSync(failing, `#!/bin/sh\nfor a in "$@"; do if [ "$a" = checkout-index ]; then echo "fatal: no space left" >&2; exit 128; fi; done\nexec git "$@"\n`)
  chmodSync(failing, 0o755)
  const broken = createGit({ repo: repo.dir, gitBin: failing })
  const half = join(parent, 'half made')
  await assert.rejects(broken.materialize({ commit: repo.head, dir: half }), isError('E_GIT'))
  assert.ok(!existsSync(half), 'the directory is removed on failure')
})

test('materialize refuses to hand out a directory that does not reproduce the commit', async (t) => {
  const repo = makeRepo()
  const git = createGit({ repo: repo.dir })
  // A tree with two names that differ only in case cannot be written on a case-insensitive filesystem.
  const built = await git.buildCommit({ base: repo.head, parents: [repo.head], files: { 'Case.txt': 'upper\n', 'case.txt': 'lower\n' } })
  const probe = tmp()
  writeFileSync(join(probe, 'Probe'), 'x')
  const caseInsensitive = existsSync(join(probe, 'probe'))
  const dir = join(tmp(), 'scratch')
  if (caseInsensitive) {
    await assert.rejects(git.materialize({ commit: built.commit, dir }), (error) => {
      assert.equal(error.code, 'E_GIT_MATERIALIZE')
      assert.ok(error.details.paths.some((p) => p.toLowerCase() === 'case.txt'), JSON.stringify(error.details.paths))
      return true
    })
    assert.ok(!existsSync(dir), 'the unfaithful directory is removed')
  } else {
    await git.materialize({ commit: built.commit, dir })
    assert.equal(readFileSync(join(dir, 'Case.txt'), 'utf8'), 'upper\n')
    assert.equal(readFileSync(join(dir, 'case.txt'), 'utf8'), 'lower\n')
    t.diagnostic('case-sensitive filesystem: both names were written')
  }
})

test('withScratch removes the scratch repository on every exit path', async () => {
  const repo = makeRepo()
  const git = createGit({ repo: repo.dir })
  const dir = join(tmp(), 'scratch')
  const seen = await git.withScratch({ commit: repo.head, dir }, async (scratch) => {
    assert.equal(scratch, dir)
    return readFileSync(join(scratch, 'src/a.txt'), 'utf8')
  })
  assert.equal(seen, 'alpha\n')
  assert.ok(!existsSync(dir))
  await assert.rejects(git.withScratch({ commit: repo.head, dir }, async () => {
    throw new Error('the step failed')
  }), /the step failed/)
  assert.ok(!existsSync(dir), 'removed when the step throws')
})

test('a whole attempt-shaped sequence never touches the user\'s index, working tree, HEAD or branches', async () => {
  const repo = makeRepo({ 'src/a.txt': 'alpha\n', 'test/a.test.txt': 'expect\n' })
  write(repo.dir, 'src/a.txt', 'the human is editing this right now\n')
  write(repo.dir, 'scratch notes.txt', 'untracked\n')
  write(repo.dir, 'staged.txt', 'staged\n')
  human(repo.dir, ['add', 'staged.txt'])
  const before = fingerprint(repo.dir)
  const git = createGit({ repo: repo.dir })

  const integration = 'refs/heads/ratchet/integration'
  await git.updateRef(integration, repo.head, null)
  const cb = await git.buildCommit({ base: repo.head, parents: [repo.head], files: { 'test/new.test.txt': 'contract\n' }, message: 'contract base' })
  const work = join(tmp(), 'worker')
  await git.materialize({ commit: cb.commit, dir: work })
  write(work, 'src/a.txt', 'alpha fixed\n')
  write(work, 'test/new.test.txt', 'tampered\n')
  await git.changedFileSizes({ dir: work, base: cb.commit })
  const candidate = await git.snapshot({ dir: work, parent: cb.commit })
  await git.updateRef('refs/heads/ratchet/wip/T1-a1', candidate.commit, null)
  const restored = await git.buildCommit({ base: candidate.commit, parents: [cb.commit], take: [{ from: cb.commit, paths: ['test/new.test.txt'] }], message: 'restore protected' })
  assert.deepEqual((await git.diffTree(cb.commit, restored.commit)).map((c) => c.path), ['src/a.txt'])
  const gate = join(tmp(), 'gate')
  await git.withScratch({ commit: restored.commit, dir: gate }, async (scratch) => {
    assert.equal(readFileSync(join(scratch, 'test/new.test.txt'), 'utf8'), 'contract\n')
    assert.equal(readFileSync(join(scratch, 'src/a.txt'), 'utf8'), 'alpha fixed\n')
  })
  assert.deepEqual(await git.updateRef(integration, restored.commit, repo.head), { ok: true })
  await git.updateRef('refs/heads/ratchet/task/T1', restored.commit, null)
  await git.deleteRef('refs/heads/ratchet/wip/T1-a1', candidate.commit)
  assert.equal(await git.isAncestor(repo.head, restored.commit), true)

  assert.deepEqual(fingerprint(repo.dir), before)
  assert.deepEqual((await git.listRefs('refs/heads/ratchet/')).map((r) => r.ref), ['refs/heads/ratchet/integration', 'refs/heads/ratchet/task/T1'])
})

describe('git', { concurrency: 4 }, () => {
  for (const [name, fn] of collected) runTest(name, fn)
})
