import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { after, test } from 'node:test'
import { RatchetError, exitCodeFor } from '../../src/errors.mjs'
import {
  STATE_DIR_NAME, assertWorkRoot, cacheHome, checkWorkRoot, configFile, createPaths, defaultWorkRoot, isInside,
  parseWorkName, resolveStateDir, resolveWorkRoot, workName,
} from '../../src/paths.mjs'

const created = []
function tmp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet paths ')))
  created.push(dir)
  return dir
}
after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

const sha8 = (text) => createHash('sha256').update(text).digest('hex').slice(0, 8)
const usagePath = (error) => error instanceof RatchetError && error.code === 'E_USAGE_PATH' && exitCodeFor(error) === 3

test('the state directory is <repo>/.ratchet unless --state or RATCHET_STATE overrides it', () => {
  assert.equal(STATE_DIR_NAME, '.ratchet')
  assert.equal(resolveStateDir({ repo: '/work/my repo', env: {} }), '/work/my repo/.ratchet')
  assert.equal(resolveStateDir({ repo: '/work/repo', env: { RATCHET_STATE: '/var/state dir' } }), '/var/state dir')
  assert.equal(resolveStateDir({ repo: '/work/repo', state: '/flag/state', env: { RATCHET_STATE: '/env/state' } }), '/flag/state', 'the flag wins over the environment')
  assert.equal(resolveStateDir({ repo: '/work/repo', state: 'rel/state', env: {}, cwd: '/cwd' }), '/cwd/rel/state')
  assert.equal(resolveStateDir({ repo: '/work/repo', env: { RATCHET_STATE: 'rel' }, cwd: '/cwd' }), '/cwd/rel')
  assert.equal(resolveStateDir({ repo: '/work/repo', state: '', env: { RATCHET_STATE: '' } }), '/work/repo/.ratchet', 'empty overrides are ignored')
  assert.equal(resolveStateDir({ repo: '/work/repo', state: null, env: {} }), '/work/repo/.ratchet')
})

test('the cache directory: XDG_CACHE_HOME, else ~/Library/Caches on macOS, else ~/.cache', () => {
  assert.equal(cacheHome({ env: { XDG_CACHE_HOME: '/xdg/cache', HOME: '/home/u' }, platform: 'linux' }), '/xdg/cache')
  assert.equal(cacheHome({ env: { XDG_CACHE_HOME: '/xdg/cache', HOME: '/Users/u' }, platform: 'darwin' }), '/xdg/cache', 'XDG wins on macOS too')
  assert.equal(cacheHome({ env: { HOME: '/Users/u' }, platform: 'darwin' }), '/Users/u/Library/Caches')
  assert.equal(cacheHome({ env: { HOME: '/home/u' }, platform: 'linux' }), '/home/u/.cache')
  assert.equal(cacheHome({ env: { HOME: '/home/u' }, platform: 'freebsd' }), '/home/u/.cache')
  assert.equal(cacheHome({ env: { XDG_CACHE_HOME: '', HOME: '/home/u' }, platform: 'linux' }), '/home/u/.cache', 'an empty XDG_CACHE_HOME is unset')
  assert.equal(cacheHome({ env: { XDG_CACHE_HOME: 'relative/cache', HOME: '/home/u' }, platform: 'linux' }), '/home/u/.cache', 'a relative XDG_CACHE_HOME is invalid and ignored')
  assert.equal(cacheHome({ env: {}, platform: 'linux', home: '/explicit' }), '/explicit/.cache')
  assert.equal(cacheHome({ env: {}, platform: 'linux' }), join(homedir(), '.cache'))
})

test('the default work root is <cache>/ratchet/<repo-basename>-<first 8 hex of sha256(repo path)>', () => {
  const repo = '/Users/someone/Dev/my project'
  const expectedName = `my project-${sha8(repo)}`
  assert.match(expectedName, /^my project-[0-9a-f]{8}$/)
  assert.equal(
    defaultWorkRoot({ repo, env: { XDG_CACHE_HOME: '/xdg' }, platform: 'darwin' }),
    `/xdg/ratchet/${expectedName}`,
  )
  assert.equal(
    defaultWorkRoot({ repo, env: { HOME: '/Users/someone' }, platform: 'darwin' }),
    `/Users/someone/Library/Caches/ratchet/${expectedName}`,
  )
  assert.equal(
    defaultWorkRoot({ repo, env: { HOME: '/home/someone' }, platform: 'linux' }),
    `/home/someone/.cache/ratchet/${expectedName}`,
  )
})

test('two repositories with the same basename get different default work roots', () => {
  const env = { XDG_CACHE_HOME: '/xdg' }
  const a = defaultWorkRoot({ repo: '/a/app', env })
  const b = defaultWorkRoot({ repo: '/b/app', env })
  assert.notEqual(a, b)
  assert.equal(basename(a).slice(0, 4), 'app-')
  assert.equal(basename(b).slice(0, 4), 'app-')
  assert.equal(defaultWorkRoot({ repo: '/a/app/', env }), a, 'a trailing slash does not change the hash')
})

test('resolveWorkRoot: "" is the default, an absolute path is used as is, a relative one is against the repository', () => {
  const env = { XDG_CACHE_HOME: '/xdg' }
  assert.equal(resolveWorkRoot({ repo: '/r/app', configured: '', env }), defaultWorkRoot({ repo: '/r/app', env }))
  assert.equal(resolveWorkRoot({ repo: '/r/app', env }), defaultWorkRoot({ repo: '/r/app', env }))
  assert.equal(resolveWorkRoot({ repo: '/r/app', configured: '/big disk/work', env }), '/big disk/work')
  assert.equal(resolveWorkRoot({ repo: '/r/app', configured: '/big disk/work/', env }), '/big disk/work')
  assert.equal(resolveWorkRoot({ repo: '/r/app', configured: '../app-work', env }), '/r/app-work')
  assert.equal(resolveWorkRoot({ repo: '/r/app', configured: 'inside', env }), '/r/app/inside')
})

test('isInside: a directory contains itself and its descendants only', () => {
  assert.equal(isInside('/a/b', '/a/b'), true)
  assert.equal(isInside('/a/b', '/a/b/c/d'), true)
  assert.equal(isInside('/a/b', '/a/bc'), false)
  assert.equal(isInside('/a/b', '/a'), false)
  assert.equal(isInside('/a/b', '/x/y'), false)
  assert.equal(isInside('/a/b/', '/a/b/..c'), true)
  assert.equal(isInside('/a/b', '/a/b/../c'), false)
})

test('the state directory layout matches DESIGN.md section 2', () => {
  const paths = createPaths({ stateDir: '/repo/.ratchet', workRoot: '/cache/work' })
  const s = (rel) => `/repo/.ratchet/${rel}`
  assert.equal(paths.stateDir, '/repo/.ratchet')
  assert.equal(paths.config(), s('config.json'))
  assert.equal(configFile('/repo/.ratchet'), paths.config(), 'the config path is available before the work root is known')
  assert.equal(paths.goal(), s('GOAL.md'))
  assert.equal(paths.goalLock(), s('goal.lock.json'))
  assert.equal(paths.decisions(), s('DECISIONS.md'))
  assert.equal(paths.lessons(), s('LESSONS.md'))
  assert.equal(paths.state(), s('state.json'))
  assert.equal(paths.integrity(), s('integrity.json'))
  assert.equal(paths.checkpoint(), s('CHECKPOINT.md'))
  assert.equal(paths.tasksDir(), s('tasks'))
  assert.equal(paths.task('T0001'), s('tasks/T0001.json'))
  assert.equal(paths.task('my_task-2'), s('tasks/my_task-2.json'))
  assert.equal(paths.journalDir(), s('journal'))
  assert.equal(paths.journal(), s('journal/journal.jsonl'))
  assert.equal(paths.journalRotated(1), s('journal/journal.1.jsonl'))
  assert.equal(paths.journalRotated(12), s('journal/journal.12.jsonl'))
  assert.equal(paths.evidenceRoot(), s('evidence'))
  assert.equal(paths.evidenceTaskDir('T0001'), s('evidence/T0001'))
  assert.equal(paths.evidenceDir('T0001', 2), s('evidence/T0001/2'))
  assert.equal(paths.evidence('T0001', 2, 'gate.json'), s('evidence/T0001/2/gate.json'))
  assert.equal(paths.evidence('T0001', 1, 'extra-V1.out'), s('evidence/T0001/1/extra-V1.out'))
  assert.equal(paths.evidence('T0001', 1, 'report.invalid.json'), s('evidence/T0001/1/report.invalid.json'))
  assert.equal(paths.escalationsDir(), s('escalations'))
  assert.equal(paths.escalation('E0001'), s('escalations/E0001.json'))
  assert.equal(paths.auditsDir(), s('audits'))
  assert.equal(paths.auditDir(3), s('audits/3'))
  assert.equal(paths.plansDir(), s('plans'))
  assert.equal(paths.planDir(1), s('plans/1'))
  assert.equal(paths.canaryRoot(), s('canary'))
  assert.equal(paths.canaryDir(4), s('canary/4'))
  assert.equal(paths.canaryCase(4, 'defect'), s('canary/4/defect'))
  assert.equal(paths.canaryCase(4, 'correct'), s('canary/4/correct'))
  assert.equal(paths.heldoutDir(), s('heldout'))
  assert.equal(paths.heldoutTaskDir('T0001'), s('heldout/T0001'))
  assert.equal(paths.heldoutCheckDir('T0001', 'V1'), s('heldout/T0001/V1'))
  assert.equal(paths.dshDir(), s('dsh'))
  assert.equal(paths.dshOverlay(), s('dsh/worker.patch.yml'))
  assert.equal(paths.lock(), s('lock'))
  assert.equal(paths.pause(), s('PAUSE'))
  assert.equal(paths.halt(), s('HALT'))
  assert.ok(Object.isFrozen(paths))
})

test('state-relative paths, as stored in the ledger, convert both ways and cannot escape', () => {
  const paths = createPaths({ stateDir: '/repo/.ratchet', workRoot: '/cache/work' })
  assert.equal(paths.stateRel('/repo/.ratchet/evidence/T0001/2/gate.json'), 'evidence/T0001/2/gate.json')
  assert.equal(paths.stateRel(paths.evidenceDir('T0001', 1)), 'evidence/T0001/1')
  assert.equal(paths.fromStateRel('evidence/T0001/2/gate.json'), '/repo/.ratchet/evidence/T0001/2/gate.json')
  assert.equal(paths.fromStateRel(paths.stateRel(paths.task('T0002'))), paths.task('T0002'))
  for (const outside of ['/repo/.ratchet', '/repo', '/repo/.ratchetx/a', '/elsewhere/file']) {
    assert.throws(() => paths.stateRel(outside), usagePath, outside)
  }
  for (const bad of ['../x', 'evidence/../../x', '/abs', '', 'a//b', './a', 'a/.', 42, null]) {
    assert.throws(() => paths.fromStateRel(bad), usagePath, String(bad))
  }
})

test('ids and names that would leave their directory are refused', () => {
  const paths = createPaths({ stateDir: '/repo/.ratchet', workRoot: '/cache/work' })
  for (const bad of ['../x', 'a/b', '', '.', '..', 'T 1', 'T.1', 'x'.repeat(65), null, undefined, 7]) {
    assert.throws(() => paths.task(bad), usagePath, `task(${JSON.stringify(bad)})`)
  }
  assert.throws(() => paths.escalation('../E1'), usagePath)
  assert.throws(() => paths.evidenceDir('T1', -1), usagePath)
  assert.throws(() => paths.evidenceDir('T1', 1.5), usagePath)
  assert.throws(() => paths.evidenceDir('T1', '1'), usagePath)
  assert.throws(() => paths.evidence('T1', 1, '../gate.json'), usagePath)
  assert.throws(() => paths.evidence('T1', 1, 'a/b'), usagePath)
  assert.throws(() => paths.evidence('T1', 1, '.hidden'), usagePath)
  assert.throws(() => paths.heldoutCheckDir('T1', '../V1'), usagePath)
  assert.throws(() => paths.journalRotated(0), usagePath)
  assert.throws(() => paths.canaryCase(1, 'other'), usagePath)
  assert.throws(() => paths.auditDir('3'), usagePath)
  assert.equal(paths.evidenceDir('T1', 0), '/repo/.ratchet/evidence/T1/0', 'attempt 0 is the canary')
})

test('createPaths needs absolute roots', () => {
  assert.throws(() => createPaths({ stateDir: 'rel', workRoot: '/abs' }), TypeError)
  assert.throws(() => createPaths({ stateDir: '/abs', workRoot: 'rel' }), TypeError)
})

test('scratch repositories and I/O directories live under the work root, each call a new directory', () => {
  const paths = createPaths({ stateDir: '/repo/.ratchet', workRoot: '/cache/work root' })
  assert.equal(paths.workRoot, '/cache/work root')
  assert.equal(paths.scratchRoot(), '/cache/work root/scratch')
  assert.equal(paths.ioRoot(), '/cache/work root/io')

  const fields = { taskId: 'T0001', attempt: 2, purpose: 'worker' }
  const scratchA = paths.scratch(fields)
  const scratchB = paths.scratch(fields)
  assert.notEqual(scratchA, scratchB, 'never the same directory twice')
  assert.equal(dirname(scratchA), '/cache/work root/scratch')
  assert.match(basename(scratchA), /^T0001\.a2\.worker\.[0-9a-f]{12}$/)

  const ioA = paths.io(fields)
  const ioB = paths.io(fields)
  assert.notEqual(ioA, ioB, 'an I/O directory is never shared between invocations')
  assert.equal(dirname(ioA), '/cache/work root/io')
  assert.match(basename(ioA), /^T0001\.a2\.worker\.[0-9a-f]{12}$/)

  assert.equal(paths.ioOut(ioA), `${ioA}/out`)
  assert.equal(paths.ioTaskFile(ioA), `${ioA}/task.json`)
  assert.equal(paths.ioReportFile(ioA), `${ioA}/report.json`)
  assert.equal(paths.ioPromptFile(ioA), `${ioA}/prompt.md`)
  assert.equal(paths.ioDiffFile(ioA), `${ioA}/diff.patch`)

  const audit = paths.scratch({ purpose: 'audit' })
  assert.match(basename(audit), /^audit\.[0-9a-f]{12}$/)

  for (const p of [scratchA, ioA, audit, paths.ioOut(ioA)]) {
    assert.equal(isInside('/cache/work root', p), true)
    assert.equal(isInside('/repo/.ratchet', p), false, 'no role path is inside the state directory')
  }
})

test('work directory names carry task id and attempt and parse back', () => {
  assert.equal(workName({ taskId: 'T0001', attempt: 2, purpose: 'gate', unique: '0123456789ab' }), 'T0001.a2.gate.0123456789ab')
  assert.equal(workName({ purpose: 'baseline', unique: 'abcdefabcdef' }), 'baseline.abcdefabcdef')
  assert.equal(workName({ taskId: 'CANARY', attempt: 0, purpose: 'verify', unique: '0123456789ab' }), 'CANARY.a0.verify.0123456789ab')

  assert.deepEqual(parseWorkName('T0001.a2.gate.0123456789ab'), { taskId: 'T0001', attempt: 2, purpose: 'gate', unique: '0123456789ab' })
  assert.deepEqual(parseWorkName('baseline.abcdefabcdef'), { taskId: null, attempt: null, purpose: 'baseline', unique: 'abcdefabcdef' })

  // Human-chosen ids may contain "-" and "_" and even look like parts of a name.
  for (const taskId of ['my-task_2', 'a-a3-worker', '-', '_', 'T0001-a2', 'a'.repeat(32)]) {
    const name = workName({ taskId, attempt: 17, purpose: 're-admit' })
    assert.deepEqual(
      { ...parseWorkName(name), unique: 'x' },
      { taskId, attempt: 17, purpose: 're-admit', unique: 'x' },
      name,
    )
  }

  for (const junk of ['', 'T0001', 'random-dir', 'T0001.a2.gate', 'T0001.a2.gate.xyz', 'T0001.ax.gate.0123456789ab', '.DS_Store', 'a.b.c.d.e', null, 5]) {
    assert.equal(parseWorkName(junk), null, String(junk))
  }

  assert.throws(() => workName({ taskId: 'T/1', attempt: 1, purpose: 'worker' }), usagePath)
  assert.throws(() => workName({ taskId: 'T.1', attempt: 1, purpose: 'worker' }), usagePath)
  assert.throws(() => workName({ taskId: 'T1', attempt: -1, purpose: 'worker' }), usagePath)
  assert.throws(() => workName({ taskId: 'T1', purpose: 'worker' }), usagePath, 'a task needs an attempt')
  assert.throws(() => workName({ attempt: 1, purpose: 'worker' }), usagePath, 'an attempt needs a task')
  assert.throws(() => workName({ purpose: 'Worker' }), usagePath)
  assert.throws(() => workName({ purpose: '../x' }), usagePath)
  assert.throws(() => workName({ purpose: 'worker', unique: 'nothex' }), usagePath)
})

test('describeWorkDir identifies directories directly under scratch/ and io/, and nothing else', () => {
  const paths = createPaths({ stateDir: '/repo/.ratchet', workRoot: '/cache/work' })
  const scratch = paths.scratch({ taskId: 'T0007', attempt: 3, purpose: 'worker' })
  const described = paths.describeWorkDir(scratch)
  assert.equal(described.kind, 'scratch')
  assert.equal(described.taskId, 'T0007')
  assert.equal(described.attempt, 3)
  assert.equal(described.purpose, 'worker')
  assert.equal(described.name, basename(scratch))

  const io = paths.io({ purpose: 'planner' })
  assert.deepEqual(
    { ...paths.describeWorkDir(io), unique: 'x', name: 'x' },
    { kind: 'io', name: 'x', taskId: null, attempt: null, purpose: 'planner', unique: 'x' },
  )

  assert.equal(paths.describeWorkDir('/cache/work/scratch'), null)
  assert.equal(paths.describeWorkDir(`${scratch}/src`), null, 'not a path below a work directory')
  assert.equal(paths.describeWorkDir('/cache/work/scratch/stray-dir'), null)
  assert.equal(paths.describeWorkDir('/cache/work/other/T0007.a3.worker.0123456789ab'), null)
  assert.equal(paths.describeWorkDir('/elsewhere/scratch/T0007.a3.worker.0123456789ab'), null)
})

test('a work root outside the repository and the state directory is accepted', () => {
  const base = tmp()
  const repo = join(base, 'repo')
  const stateDir = join(repo, '.ratchet')
  mkdirSync(stateDir, { recursive: true })
  const result = checkWorkRoot({ repo, stateDir, workRoot: join(base, 'aux', 'work') })
  assert.deepEqual(result, { ok: true, problems: [] })
  assertWorkRoot({ repo, stateDir, workRoot: join(base, 'aux', 'work') })
  assert.equal(checkWorkRoot({ repo, stateDir, workRoot: `${repo}-work` }).ok, true, 'a sibling whose name starts with the repository name is outside')
})

test('a work root inside the repository working tree is refused', () => {
  const base = tmp()
  const repo = join(base, 'repo')
  const stateDir = join(repo, '.ratchet')
  mkdirSync(stateDir, { recursive: true })
  for (const workRoot of [join(repo, 'work'), repo, join(repo, 'deep', 'er', 'work')]) {
    const result = checkWorkRoot({ repo, stateDir, workRoot })
    assert.equal(result.ok, false, workRoot)
    assert.ok(result.problems.some((p) => p.code === 'inside-repo'), JSON.stringify(result.problems))
  }
})

test('a work root inside the state directory is refused, wherever the state directory is', () => {
  const base = tmp()
  const repo = join(base, 'repo')
  mkdirSync(join(repo, '.ratchet'), { recursive: true })
  const inDefaultState = checkWorkRoot({ repo, stateDir: join(repo, '.ratchet'), workRoot: join(repo, '.ratchet', 'work') })
  assert.deepEqual(inDefaultState.problems.map((p) => p.code).sort(), ['inside-repo', 'inside-state'])

  const externalState = join(base, 'state elsewhere')
  mkdirSync(externalState)
  for (const workRoot of [join(externalState, 'work'), externalState]) {
    const result = checkWorkRoot({ repo, stateDir: externalState, workRoot })
    assert.equal(result.ok, false)
    assert.deepEqual(result.problems.map((p) => p.code), ['inside-state'])
  }
})

test('a work root that reaches into the repository through a symlink is refused', () => {
  const base = tmp()
  const repo = join(base, 'repo')
  const stateDir = join(repo, '.ratchet')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(join(repo, 'hidden'))
  const link = join(base, 'looks-outside')
  symlinkSync(join(repo, 'hidden'), link)
  for (const workRoot of [link, join(link, 'not', 'created', 'yet')]) {
    const result = checkWorkRoot({ repo, stateDir, workRoot })
    assert.equal(result.ok, false, workRoot)
    assert.ok(result.problems.some((p) => p.code === 'inside-repo'))
  }
  // And the other way round: a repository given through a symlink is still recognised.
  const repoLink = join(base, 'repo-link')
  symlinkSync(repo, repoLink)
  assert.equal(checkWorkRoot({ repo: repoLink, stateDir: join(repoLink, '.ratchet'), workRoot: join(repo, 'work') }).ok, false)
})

test('a work root that contains the repository or the state directory is refused', () => {
  const base = tmp()
  const repo = join(base, 'projects', 'repo')
  const stateDir = join(repo, '.ratchet')
  mkdirSync(stateDir, { recursive: true })
  const result = checkWorkRoot({ repo, stateDir, workRoot: join(base, 'projects') })
  assert.equal(result.ok, false)
  assert.deepEqual(result.problems.map((p) => p.code).sort(), ['contains-repo', 'contains-state'])

  const externalState = join(base, 'cache', 'state')
  mkdirSync(externalState, { recursive: true })
  const second = checkWorkRoot({ repo, stateDir: externalState, workRoot: join(base, 'cache') })
  assert.deepEqual(second.problems.map((p) => p.code), ['contains-state'])
})

test('assertWorkRoot throws a configuration error (exit 3) that names the problem', () => {
  const base = tmp()
  const repo = join(base, 'repo')
  const stateDir = join(repo, '.ratchet')
  mkdirSync(stateDir, { recursive: true })
  assert.throws(
    () => assertWorkRoot({ repo, stateDir, workRoot: join(repo, 'work') }),
    (error) =>
      error instanceof RatchetError && error.code === 'E_CONFIG_WORKROOT' && exitCodeFor(error) === 3 &&
      error.message.includes('inside the repository working tree') && error.details.problems[0].code === 'inside-repo',
  )
})

test('the default work root for a real repository passes the check', () => {
  const base = tmp()
  const repo = join(base, 'repo')
  mkdirSync(join(repo, '.ratchet'), { recursive: true })
  const workRoot = defaultWorkRoot({ repo, env: { XDG_CACHE_HOME: join(base, 'cache') } })
  assert.equal(workRoot, join(base, 'cache', 'ratchet', `repo-${sha8(repo)}`))
  assert.equal(checkWorkRoot({ repo, stateDir: join(repo, '.ratchet'), workRoot }).ok, true)
  assert.equal(sep, '/')
})
