import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { initConfig } from '../../src/config.mjs'
import { createContext, createLog, locateProject, openProject } from '../../src/context.mjs'
import { RatchetError, exitCodeFor } from '../../src/errors.mjs'
import { jsonText } from '../../src/fsx.mjs'
import { acquireLock } from '../../src/lock.mjs'
import { defaultWorkRoot } from '../../src/paths.mjs'
import { loadState, saveState } from '../../src/state.mjs'

const created = []
function tmp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet context ')))
  created.push(dir)
  return dir
}
after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

const HUMAN_ENV = (() => {
  const env = { ...process.env }
  for (const name of Object.keys(env)) {
    if (name.startsWith('GIT_') || name.startsWith('RATCHET_')) delete env[name]
  }
  return { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'Human', GIT_AUTHOR_EMAIL: 'h@example.invalid', GIT_COMMITTER_NAME: 'Human', GIT_COMMITTER_EMAIL: 'h@example.invalid' }
})()

function human(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: HUMAN_ENV })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}\n${r.stderr}`)
  return r.stdout.trim()
}

/** A clean environment for the code under test: no RATCHET_* or GIT_* inherited from the test runner. */
function envWith(extra = {}) {
  const env = { ...process.env }
  for (const name of Object.keys(env)) {
    if (name.startsWith('GIT_') || name.startsWith('RATCHET_')) delete env[name]
  }
  return { ...env, ...extra }
}

/** A git repository with one commit; `init` also writes a valid config.json into the state directory. */
function makeProject({ init = true, stateDir, config = {} } = {}) {
  const root = tmp()
  const repo = join(root, 'my project')
  mkdirSync(join(repo, 'src', 'deep'), { recursive: true })
  human(repo, ['init', '-q', '-b', 'main'])
  writeFileSync(join(repo, 'src', 'a.txt'), 'a\n')
  human(repo, ['add', '-A'])
  human(repo, ['commit', '-q', '-m', 'initial'])
  const state = stateDir ?? join(repo, '.ratchet')
  const work = join(root, 'work root')
  if (init) {
    mkdirSync(state, { recursive: true })
    writeFileSync(join(state, 'config.json'), jsonText({ ...initConfig(), worktreeRoot: work, ...config }))
  }
  return { root, repo, state, work, head: human(repo, ['rev-parse', 'HEAD']) }
}

const refused = (code) => (error) => {
  assert.ok(error instanceof RatchetError, String(error))
  assert.equal(error.code, code)
  assert.equal(exitCodeFor(error), 3, 'a refusal: exit 3')
  return true
}

test('openProject returns the context of docs/CONVENTIONS.md', async () => {
  const project = makeProject()
  const ctx = await openProject({ repo: project.repo, env: envWith() })
  assert.deepEqual(Object.keys(ctx), ['repo', 'stateDir', 'workRoot', 'paths', 'config', 'clock', 'env', 'log', 'git', 'integrity', 'journal', 'lock'])
  assert.equal(ctx.repo, project.repo)
  assert.equal(ctx.stateDir, join(project.repo, '.ratchet'))
  assert.equal(ctx.workRoot, project.work)
  assert.equal(ctx.paths.stateDir, ctx.stateDir)
  assert.equal(ctx.paths.workRoot, ctx.workRoot)
  assert.equal(ctx.paths.task('T0001'), join(project.repo, '.ratchet', 'tasks', 'T0001.json'))

  assert.equal(ctx.config.version, 1)
  assert.equal(ctx.config.mainBranch, 'main')
  assert.equal(ctx.config.monitor.pollSeconds, 15, 'defaults are applied')
  assert.ok(Object.isFrozen(ctx.config) && Object.isFrozen(ctx.config.monitor), 'the configuration is frozen')

  assert.ok(ctx.clock.now() instanceof Date)
  assert.match(ctx.clock.iso(), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  assert.equal(typeof ctx.clock.mono(), 'number')
  assert.ok(Object.isFrozen(ctx.env))
  assert.equal(ctx.env.PATH, process.env.PATH)
  assert.equal(typeof ctx.log, 'function')
  assert.equal(ctx.lock, null, 'no lock until one is acquired')

  // The bound helpers work on this project.
  assert.equal(await ctx.git.resolveCommit('main'), project.head)
  ctx.integrity.writeJson(ctx.paths.task('T0001'), { id: 'T0001' })
  assert.ok(existsSync(join(project.repo, '.ratchet', 'tasks', 'T0001.json')))
  const event = ctx.journal.append('task.created', { taskId: 'T0001', origin: 'human' })
  assert.equal(event.seq, 1)
  assert.deepEqual(ctx.journal.read(), [event])
  assert.deepEqual(saveState(ctx, loadState(ctx)).tick, 0)
  assert.equal(readFileSync(join(project.repo, '.ratchet', 'journal', 'journal.jsonl'), 'utf8'), `${JSON.stringify(event)}\n`)
})

test('the context is sealed: lock can be assigned, no field can be added', async () => {
  const project = makeProject()
  const ctx = await openProject({ repo: project.repo, env: envWith() })
  assert.throws(() => {
    ctx.extra = 1
  }, TypeError)
  const got = await acquireLock(ctx, { mode: 'cli' })
  assert.equal(got.acquired, true)
  assert.equal(ctx.lock, got.lock)
  assert.equal(ctx.lock.token, JSON.parse(readFileSync(join(project.repo, '.ratchet', 'lock'), 'utf8')).token)
  ctx.lock.release()
  assert.equal(ctx.lock, null)
})

test('while the lock is held, sealed writes and ref updates confirm its token; a process that lost the lock writes nothing', async () => {
  const project = makeProject()
  const ctx = await openProject({ repo: project.repo, env: envWith() })
  const ref = 'refs/heads/ratchet/integration'

  // Without the lock nothing is confirmed (commands such as `pause` run that way).
  ctx.integrity.writeJson(ctx.paths.state(), { version: 1, tick: 0 })
  // With the lock held, writes go through.
  await acquireLock(ctx, { mode: 'tick' })
  ctx.integrity.writeJson(ctx.paths.task('T0001'), { id: 'T0001' })
  assert.deepEqual(await ctx.git.updateRef(ref, project.head, null), { ok: true })

  // Another supervisor replaced the lock.
  const lockFile = join(project.repo, '.ratchet', 'lock')
  const theirs = { ...JSON.parse(readFileSync(lockFile, 'utf8')), token: 'another-supervisor' }
  writeFileSync(lockFile, jsonText(theirs))
  const lockLost = (error) => error instanceof RatchetError && error.code === 'E_LOCK_LOST' && exitCodeFor(error) === 1
  assert.throws(() => ctx.integrity.writeJson(ctx.paths.task('T0001'), { id: 'T0001', status: 'running' }), lockLost)
  assert.throws(() => ctx.integrity.writeJson(ctx.paths.task('T0002'), { id: 'T0002' }), lockLost)
  assert.throws(() => saveState(ctx, loadState(ctx)), lockLost)
  assert.throws(() => ctx.integrity.remove(ctx.paths.task('T0001')), lockLost)
  await assert.rejects(ctx.git.updateRef('refs/heads/ratchet/task/T0001', project.head, null), lockLost)
  await assert.rejects(ctx.git.deleteRef(ref, project.head), lockLost)
  assert.deepEqual(JSON.parse(readFileSync(ctx.paths.task('T0001'), 'utf8')), { id: 'T0001' }, 'the ledger was not written')
  assert.ok(!existsSync(ctx.paths.task('T0002')))
  assert.equal(await ctx.git.resolveRef(ref), project.head)
  assert.equal(await ctx.git.resolveRef('refs/heads/ratchet/task/T0001'), null)
  assert.equal(ctx.journal.append('tick.error', { step: 'dispatch', message: 'lock lost' }).type, 'tick.error', 'the journal can still say what happened')
  assert.throws(() => ctx.lock.release(), lockLost)
  assert.deepEqual(JSON.parse(readFileSync(lockFile, 'utf8')), theirs, 'the other supervisor\'s lock is untouched')
  assert.equal(ctx.lock, null)
})

test('the repository is found from any directory inside it and named by its real path', async () => {
  const project = makeProject()
  const fromDeep = await openProject({ repo: join(project.repo, 'src', 'deep'), env: envWith() })
  assert.equal(fromDeep.repo, project.repo)
  assert.equal(fromDeep.stateDir, join(project.repo, '.ratchet'))

  const link = join(project.root, 'link to project')
  symlinkSync(project.repo, link)
  const viaLink = await openProject({ repo: link, env: envWith() })
  assert.equal(viaLink.repo, project.repo, 'a symbolic link is resolved')

  const relative = await openProject({ repo: 'src', cwd: project.repo, env: envWith() })
  assert.equal(relative.repo, project.repo, 'a relative --repo is resolved against the current directory')
  const implicit = await openProject({ cwd: join(project.repo, 'src'), env: envWith() })
  assert.equal(implicit.repo, project.repo, '--repo defaults to the current directory')
  assert.deepEqual(await locateProject({ repo: project.repo, env: envWith() }), { repo: project.repo, stateDir: join(project.repo, '.ratchet') })
})

test('the state directory: --state, then RATCHET_STATE, then <repo>/.ratchet', async () => {
  const flagState = join(tmp(), 'state from flag')
  const envState = join(tmp(), 'state from env')
  const project = makeProject()
  for (const dir of [flagState, envState]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.json'), jsonText({ ...initConfig(), worktreeRoot: project.work, plan: { maxTasks: dir === flagState ? 2 : 3 } }))
  }
  const byDefault = await openProject({ repo: project.repo, env: envWith() })
  assert.equal(byDefault.stateDir, join(project.repo, '.ratchet'))
  assert.equal(byDefault.config.plan.maxTasks, 5)

  const byEnv = await openProject({ repo: project.repo, env: envWith({ RATCHET_STATE: envState }) })
  assert.equal(byEnv.stateDir, envState)
  assert.equal(byEnv.config.plan.maxTasks, 3)
  assert.equal(byEnv.paths.config(), join(envState, 'config.json'))

  const byFlag = await openProject({ repo: project.repo, state: flagState, env: envWith({ RATCHET_STATE: envState }) })
  assert.equal(byFlag.stateDir, flagState, 'the flag wins over the environment')
  assert.equal(byFlag.config.plan.maxTasks, 2)

  const relative = await openProject({ repo: project.repo, state: 'state from flag', cwd: join(flagState, '..'), env: envWith() })
  assert.equal(relative.stateDir, flagState, 'a relative --state is resolved against the current directory')
  byFlag.integrity.writeJson(byFlag.paths.state(), { version: 1 })
  assert.ok(existsSync(join(flagState, 'state.json')))
  assert.ok(!existsSync(join(project.repo, '.ratchet', 'state.json')))
})

test('a project that is not initialised is refused with a message that says what to do', async () => {
  const project = makeProject({ init: false })
  await assert.rejects(openProject({ repo: project.repo, env: envWith() }), (error) => {
    refused('E_PRECONDITION_NOT_INITIALISED')(error)
    assert.match(error.message, /not a ratchet project/)
    assert.match(error.message, /ratchet init/)
    assert.ok(error.message.includes(join(project.repo, '.ratchet', 'config.json')))
    assert.equal(error.details.repo, project.repo)
    return true
  })
  assert.ok(!existsSync(join(project.repo, '.ratchet')), 'nothing was created')
  // A state directory elsewhere that has no config is not initialised either.
  const empty = join(tmp(), 'empty state')
  mkdirSync(empty)
  await assert.rejects(openProject({ repo: project.repo, state: empty, env: envWith() }), refused('E_PRECONDITION_NOT_INITIALISED'))
  await assert.rejects(openProject({ repo: project.repo, env: envWith({ RATCHET_STATE: join(empty, 'absent') }) }), refused('E_PRECONDITION_NOT_INITIALISED'))
})

test('a directory that is not a git repository, or does not exist, is refused', async () => {
  const dir = tmp()
  await assert.rejects(openProject({ repo: dir, env: envWith() }), (error) => {
    refused('E_USAGE_REPO')(error)
    assert.match(error.message, /not a git repository/)
    return true
  })
  await assert.rejects(openProject({ repo: join(dir, 'absent'), env: envWith() }), (error) => {
    refused('E_USAGE_REPO')(error)
    assert.match(error.message, /not a directory/)
    return true
  })
  const file = join(dir, 'a file')
  writeFileSync(file, 'x')
  await assert.rejects(openProject({ repo: file, env: envWith() }), refused('E_USAGE_REPO'))
})

test('a git that is missing or older than 2.40 is refused before anything else', async () => {
  const project = makeProject()
  const bin = join(tmp(), 'old git bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'git'), '#!/bin/sh\necho "git version 2.39.2"\n')
  chmodSync(join(bin, 'git'), 0o755)
  await assert.rejects(openProject({ repo: project.repo, env: envWith({ PATH: bin }) }), (error) => {
    refused('E_PRECONDITION_GIT_VERSION')(error)
    assert.match(error.message, /2\.39\.2 is too old.*2\.40/)
    return true
  })
  const empty = join(tmp(), 'no git here')
  mkdirSync(empty)
  await assert.rejects(openProject({ repo: project.repo, env: envWith({ PATH: empty }) }), refused('E_PRECONDITION_GIT_VERSION'))
  await assert.rejects(locateProject({ repo: project.repo, env: envWith({ PATH: empty }) }), refused('E_PRECONDITION_GIT_VERSION'))
  const ctx = await openProject({ repo: project.repo, env: envWith(), checkGit: false })
  assert.equal(ctx.repo, project.repo, 'doctor can skip the check and report the version itself')
})

test('an invalid configuration is refused, naming the problem', async () => {
  const bad = makeProject({ config: { tick: { maxAttempts: 0 }, unknownKey: true } })
  await assert.rejects(openProject({ repo: bad.repo, env: envWith() }), (error) => {
    refused('E_CONFIG')(error)
    assert.match(error.message, /tick\.maxAttempts/)
    assert.match(error.message, /unknownKey/)
    return true
  })
  const broken = makeProject()
  writeFileSync(join(broken.state, 'config.json'), '{ not json')
  await assert.rejects(openProject({ repo: broken.repo, env: envWith() }), refused('E_CONFIG'))
})

test('a work root inside the repository or the state directory is refused, unless the caller only wants to report it', async () => {
  const inside = makeProject()
  writeFileSync(join(inside.state, 'config.json'), jsonText({ ...initConfig(), worktreeRoot: join(inside.repo, 'worktrees') }))
  await assert.rejects(openProject({ repo: inside.repo, env: envWith() }), refused('E_CONFIG_WORKROOT'))
  const ctx = await openProject({ repo: inside.repo, env: envWith(), checkWorkRoot: false })
  assert.equal(ctx.workRoot, join(inside.repo, 'worktrees'), 'doctor can still open the project to report the problem')

  const inState = makeProject()
  writeFileSync(join(inState.state, 'config.json'), jsonText({ ...initConfig(), worktreeRoot: '.ratchet/work' }))
  await assert.rejects(openProject({ repo: inState.repo, env: envWith() }), refused('E_CONFIG_WORKROOT'))

  // The default work root lives in the user cache directory, outside both.
  const byDefault = makeProject()
  writeFileSync(join(byDefault.state, 'config.json'), jsonText(initConfig()))
  const cache = join(byDefault.root, 'cache home')
  const opened = await openProject({ repo: byDefault.repo, env: envWith({ XDG_CACHE_HOME: cache }) })
  assert.equal(opened.workRoot, defaultWorkRoot({ repo: byDefault.repo, env: { XDG_CACHE_HOME: cache } }))
  assert.ok(opened.workRoot.startsWith(join(cache, 'ratchet', 'my project-')))
})

test('the clock honours RATCHET_FAKE_NOW from the given environment, and a bad value is refused', async () => {
  const project = makeProject()
  const ctx = await openProject({ repo: project.repo, env: envWith({ RATCHET_FAKE_NOW: '2031-02-03T04:05:06Z' }) })
  assert.ok(ctx.clock.iso().startsWith('2031-02-03T04:'), ctx.clock.iso())
  assert.equal(ctx.env.RATCHET_FAKE_NOW, '2031-02-03T04:05:06Z')
  assert.ok(ctx.journal.append('tick.start', { tick: 1 }).ts.startsWith('2031-02-03T04:'), 'journal timestamps come from ctx.clock')
  await assert.rejects(openProject({ repo: project.repo, env: envWith({ RATCHET_FAKE_NOW: 'yesterday' }) }), refused('E_USAGE_FAKE_NOW'))
})

test('ctx.log writes to stderr only, one line per call, and keeps debug lines for RATCHET_DEBUG', () => {
  const lines = []
  const stream = { write: (text) => lines.push(text) }
  const log = createLog({}, stream)
  log('info', 'tick 3 started')
  log('warn', 'the journal holds 2 malformed lines\n')
  log('error', 'boom')
  log('debug', 'not shown')
  assert.deepEqual(lines, ['ratchet: tick 3 started\n', 'ratchet: warn: the journal holds 2 malformed lines\n', 'ratchet: error: boom\n'])
  createLog({ RATCHET_DEBUG: '1' }, stream)('debug', 'shown')
  assert.equal(lines.at(-1), 'ratchet: debug: shown\n')
  createLog({ RATCHET_DEBUG: '0' }, stream)('debug', 'still hidden')
  assert.equal(lines.length, 4)

  // The default stream is stderr: nothing reaches stdout.
  const script = `import { createLog } from ${JSON.stringify(new URL('../../src/context.mjs', import.meta.url).href)}\ncreateLog()('info', 'to stderr')\n`
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stdout, '')
  assert.equal(run.stderr, 'ratchet: to stderr\n')
})

test('createContext assembles a context before a configuration file exists, as init needs', async () => {
  const project = makeProject({ init: false })
  const located = await locateProject({ repo: join(project.repo, 'src'), env: envWith() })
  assert.deepEqual(located, { repo: project.repo, stateDir: join(project.repo, '.ratchet') })
  const logged = []
  const ctx = createContext({
    ...located,
    config: { ...initConfig({ mainBranch: 'main' }), worktreeRoot: project.work },
    env: envWith(),
    log: (level, message) => logged.push([level, message]),
  })
  assert.equal(ctx.config.verification.mode, 'off')
  assert.ok(Object.isFrozen(ctx.config))
  assert.ok(!existsSync(ctx.stateDir), 'assembling a context creates nothing')
  ctx.integrity.writeJson(ctx.paths.config(), ctx.config)
  ctx.journal.append('human.action', { action: 'init' })
  assert.equal(ctx.integrity.verify().ok, true)
  const reopened = await openProject({ repo: project.repo, env: envWith() })
  assert.deepEqual(reopened.config, ctx.config)
  assert.equal(reopened.journal.read().length, 1)
  assert.throws(() => createContext({ ...located, config: { version: 1 }, env: envWith() }), (error) => error instanceof RatchetError && error.code === 'E_CONFIG')
})
