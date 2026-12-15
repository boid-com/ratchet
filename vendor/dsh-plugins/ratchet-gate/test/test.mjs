// Tests for ratchet-gate: node --test test/test.mjs
// No DSH host is needed. The pure functions in lib.js are exercised directly (checks run through a
// real /bin/sh), and the hook wiring in index.js through a small fake plugin context.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter, getEventListeners } from 'node:events'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { after, describe, test } from 'node:test'
import * as plugin from '../index.js'
import * as lib from '../lib.js'
import { guidanceText, receipts, writeMessage } from '../../ratchet/src/inbox.mjs'

// ---- fixtures --------------------------------------------------------------------------------

const sandboxes = []
after(() => {
  for (const dir of sandboxes) rmSync(dir, { recursive: true, force: true })
})

/** A fresh temporary directory, by its physical spelling. */
function sandbox() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet-gate-test-')))
  sandboxes.push(dir)
  return dir
}

/** A worker directory, an I/O directory and a task file like the supervisor writes. */
function fixture(overrides = {}) {
  const dir = sandbox()
  const cwd = join(dir, 'work')
  const io = join(dir, 'io')
  mkdirSync(join(cwd, 'src'), { recursive: true })
  mkdirSync(join(cwd, 'test'), { recursive: true })
  mkdirSync(io)
  const data = {
    taskId: 'T0001',
    attempt: 1,
    cwd,
    checks: [{ id: 'check', cmd: 'exit 0', timeoutSec: 20 }],
    shell: ['/bin/sh', '-c'],
    env: {},
    protected: ['test/**', 'package.json'],
    forbidden: ['.ratchet/**'],
    reportFile: join(io, 'report.json'),
    maxContinuations: 3,
    outputTailChars: 4000,
    ...overrides,
  }
  const taskFile = join(io, 'task.json')
  writeFileSync(taskFile, JSON.stringify(data))
  // A worker run: the supervisor sets RATCHET_ROLE next to RATCHET_TASK_FILE (ratchet DESIGN.md section 3).
  const env = { RATCHET_ROLE: 'worker', RATCHET_TASK_FILE: taskFile }
  return { dir, cwd, io, data, taskFile, reportFile: data.reportFile, env, task: lib.loadTask(env) }
}

/** The environment of a worker run whose RATCHET_TASK_FILE is `taskFile`. */
const workerEnv = taskFile => ({ RATCHET_ROLE: 'worker', RATCHET_TASK_FILE: taskFile })

/** Run one shell command through runCheck with a fixture task. */
function run(cmd, { timeoutSec = 20, task: taskOverrides = {}, ...options } = {}) {
  const fx = fixture({ checks: [{ id: 'check', cmd, timeoutSec }], ...taskOverrides })
  return lib.runCheck(fx.task, fx.task.checks[0], options).then(result => ({ result, fx }))
}

/** Put an environment variable back as it was (`undefined`: unset). */
function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

async function waitFor(condition, ms = 5000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await condition()) return true
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  return false
}

// ---- globs -----------------------------------------------------------------------------------

describe('globs', () => {
  test('* matches any run of characters except /', () => {
    assert.equal(lib.matchGlob('*.json', 'package.json'), true)
    assert.equal(lib.matchGlob('*.json', 'a/package.json'), false)
    assert.equal(lib.matchGlob('src/*', 'src/a.js'), true)
    assert.equal(lib.matchGlob('src/*', 'src/a/b.js'), false)
    assert.equal(lib.matchGlob('src/*', 'src/'), true)
    assert.equal(lib.matchGlob('a*c', 'ac'), true)
  })

  test('** matches any run of characters including /', () => {
    assert.equal(lib.matchGlob('test/**', 'test/a.js'), true)
    assert.equal(lib.matchGlob('test/**', 'test/a/b/c.js'), true)
    assert.equal(lib.matchGlob('test/**', 'test'), false)
    assert.equal(lib.matchGlob('test/**', 'tests/a.js'), false)
    assert.equal(lib.matchGlob('**/*.snap', 'a/b/c.snap'), true)
    assert.equal(lib.matchGlob('**/*.snap', 'c.snap'), false)
    assert.equal(lib.matchGlob('**', 'anything/at/all'), true)
    assert.equal(lib.matchGlob('a/**/z', 'a/z'), false)
    assert.equal(lib.matchGlob('a/**/z', 'a/b/c/z'), true)
    assert.equal(lib.matchGlob('**', 'line\nbreak'), true)
  })

  test('? matches exactly one character other than /', () => {
    assert.equal(lib.matchGlob('a?c', 'abc'), true)
    assert.equal(lib.matchGlob('a?c', 'ac'), false)
    assert.equal(lib.matchGlob('a?c', 'a/c'), false)
    assert.equal(lib.matchGlob('a?c', 'abbc'), false)
  })

  test('matches the whole path, case-sensitively, and treats dot names like any other', () => {
    assert.equal(lib.matchGlob('src', 'src/a.js'), false)
    assert.equal(lib.matchGlob('a.js', 'src/a.js'), false)
    assert.equal(lib.matchGlob('README.md', 'readme.md'), false)
    assert.equal(lib.matchGlob('*', '.env'), true)
    assert.equal(lib.matchGlob('.ratchet/**', '.ratchet/state.json'), true)
    assert.equal(lib.matchGlob('**', '.git/config'), true)
  })

  test('has no braces, classes, negation or regular-expression syntax', () => {
    assert.equal(lib.matchGlob('a.b', 'axb'), false)
    assert.equal(lib.matchGlob('a.b', 'a.b'), true)
    assert.equal(lib.matchGlob('{a,b}.js', 'a.js'), false)
    assert.equal(lib.matchGlob('{a,b}.js', '{a,b}.js'), true)
    assert.equal(lib.matchGlob('[ab].js', 'a.js'), false)
    assert.equal(lib.matchGlob('[ab].js', '[ab].js'), true)
    assert.equal(lib.matchGlob('!a.js', 'b.js'), false)
    assert.equal(lib.matchGlob('!a.js', '!a.js'), true)
    assert.equal(lib.matchGlob('a+b|c(d)^$', 'a+b|c(d)^$'), true)
    assert.equal(lib.matchGlob('a+b', 'aab'), false)
    assert.equal(lib.matchGlob('a\\b', 'a\\b'), true)
  })

  test('an empty or non-string pattern or path matches nothing', () => {
    assert.equal(lib.matchGlob('', ''), false)
    assert.equal(lib.matchGlob(undefined, 'a'), false)
    assert.equal(lib.matchGlob('a', undefined), false)
  })

  test('firstMatch returns the first matching pattern', () => {
    assert.equal(lib.firstMatch(['src/**', 'test/**', '**'], 'test/a.js'), 'test/**')
    assert.equal(lib.firstMatch(['src/**'], 'test/a.js'), undefined)
    assert.equal(lib.firstMatch(undefined, 'test/a.js'), undefined)
    assert.equal(lib.firstMatch([], 'test/a.js'), undefined)
  })

  test('globToRegExp anchors the expression', () => {
    assert.equal(lib.globToRegExp('a*').source, '^a[^/]*$')
    assert.equal(lib.globToRegExp('a/**').test('xa/b'), false)
  })
})

// ---- paths -----------------------------------------------------------------------------------

describe('paths', () => {
  test('canonicalPath follows symlinks and keeps names that do not exist yet', () => {
    const dir = sandbox()
    mkdirSync(join(dir, 'real'))
    symlinkSync(join(dir, 'real'), join(dir, 'link'))
    writeFileSync(join(dir, 'real', 'a.txt'), 'a')
    assert.equal(lib.canonicalPath(join(dir, 'link', 'a.txt')), join(dir, 'real', 'a.txt'))
    assert.equal(lib.canonicalPath(join(dir, 'link', 'new', 'b.txt')), join(dir, 'real', 'new', 'b.txt'))
    assert.equal(lib.canonicalPath('/ratchet-gate-no-such-dir/x/y'), join(realpathSync('/'), 'ratchet-gate-no-such-dir', 'x', 'y'))
  })

  test('canonicalPath falls back to the plain absolute spelling when nothing resolves', () => {
    const never = () => { throw new Error('EACCES') }
    assert.equal(lib.canonicalPath('/a/b/../c', never), '/a/c')
    assert.equal(lib.canonicalPath('/', never), '/')
  })

  test('errorLabel prefers an error code and otherwise gives a bounded message', () => {
    assert.equal(lib.errorLabel(Object.assign(new Error('ENOENT: no such file, open \'/secret/path\''), { code: 'ENOENT' })), 'ENOENT')
    assert.equal(lib.errorLabel(new Error('plain message')), 'plain message')
    assert.equal(lib.errorLabel(Object.assign(new Error('numeric code'), { code: 5 })), 'numeric code')
    assert.equal(lib.errorLabel(Object.assign(new Error('empty code'), { code: '' })), 'empty code')
    assert.equal(lib.errorLabel('a thrown string'), 'a thrown string')
    assert.equal(lib.errorLabel(undefined), 'undefined')
    assert.equal(lib.errorLabel(new Error('x'.repeat(1000))).length, 300)
  })

  test('samePath compares spellings, ignoring case only on case-insensitive platforms', () => {
    assert.equal(lib.samePath('/a/b', '/a/b'), true)
    assert.equal(lib.samePath('/a/b/../b', '/a/b'), true)
    assert.equal(lib.samePath('/a/B', '/a/b', 'darwin'), true)
    assert.equal(lib.samePath('/a/B', '/a/b', 'win32'), true)
    assert.equal(lib.samePath('/a/B', '/a/b', 'linux'), false)
    assert.equal(lib.samePath('/a/b', '/a/c', 'darwin'), false)
    assert.equal(lib.samePath(undefined, '/a/b'), false)
    assert.equal(lib.samePath('/a/b', ''), false)
  })

  test('repoRelative gives a POSIX path inside the first containing root', () => {
    assert.equal(lib.repoRelative(['/a/b'], '/a/b/src/x.js'), 'src/x.js')
    assert.equal(lib.repoRelative(['/a/b'], '/a/b'), '')
    assert.equal(lib.repoRelative(['/a/b'], '/a/c/x.js'), null)
    assert.equal(lib.repoRelative(['/a/b'], '/a/bc/x.js'), null)
    assert.equal(lib.repoRelative(['/a/b'], '/a'), null)
    assert.equal(lib.repoRelative(['/a/b'], '/a/b/..x'), '..x')
    assert.equal(lib.repoRelative(['/x', '/a/b'], '/a/b/y'), 'y')
    assert.equal(lib.repoRelative([], '/a/b/y'), null)
  })
})

// ---- task file -------------------------------------------------------------------------------

describe('loadTask', () => {
  test('is inert when RATCHET_TASK_FILE is unset or blank', () => {
    assert.equal(lib.loadTask({}), null)
    assert.equal(lib.loadTask({ RATCHET_TASK_FILE: '' }), null)
    assert.equal(lib.loadTask({ RATCHET_TASK_FILE: '   ' }), null)
    assert.equal(lib.loadTask({ OTHER: 'x' }), null)
    assert.equal(lib.inertReason({}), 'RATCHET_TASK_FILE is not set')
    assert.deepEqual(lib.inspectTask({}), { task: null, problem: null, file: null })
  })

  test('is inert when the file cannot be read', () => {
    const missing = join(sandbox(), 'nope.json')
    assert.equal(lib.loadTask(workerEnv(missing)), null)
    assert.match(lib.inertReason(workerEnv(missing)), /RATCHET_TASK_FILE is unusable \(cannot read the task file: ENOENT\)/)
    const directory = sandbox()
    assert.equal(lib.loadTask(workerEnv(directory)), null)
    assert.match(lib.inertReason(workerEnv(directory)), /cannot read the task file: EISDIR/)
  })

  test('is inert when the file is not a JSON object', () => {
    const dir = sandbox()
    const file = join(dir, 'task.json')
    writeFileSync(file, '{ not json')
    assert.equal(lib.loadTask(workerEnv(file)), null)
    assert.match(lib.inertReason(workerEnv(file)), /not valid JSON/)
    for (const text of ['[]', 'null', '"x"', '3']) {
      writeFileSync(file, text)
      assert.equal(lib.loadTask(workerEnv(file)), null, text)
      assert.match(lib.inertReason(workerEnv(file)), /must hold a JSON object/)
    }
  })

  test('is inert outside a worker run, even with a valid task file, and then reads nothing', () => {
    // A planner, verifier or auditor run gets RATCHET_ROLE from the supervisor, which a checkout's .env
    // cannot replace (the Harness launcher layers .env only under names that are unset), while
    // RATCHET_TASK_FILE could come from that .env. Only RATCHET_ROLE=worker turns the plugin on.
    const fx = fixture()
    for (const role of ['verifier', 'auditor', 'planner', 'Worker', ' worker', '', undefined]) {
      const env = { RATCHET_TASK_FILE: fx.taskFile, ...(role === undefined ? {} : { RATCHET_ROLE: role }) }
      assert.equal(lib.loadTask(env), null, JSON.stringify(role))
      assert.deepEqual(lib.inspectTask(env), { task: null, problem: null, file: null }, JSON.stringify(role))
      assert.match(lib.inertReason(env), /^RATCHET_ROLE is .*, not "worker": the plugin acts only in worker runs$/)
    }
    assert.equal(lib.inertReason({ RATCHET_TASK_FILE: fx.taskFile, RATCHET_ROLE: 'verifier' }), 'RATCHET_ROLE is "verifier", not "worker": the plugin acts only in worker runs')
    assert.equal(lib.inertReason({ RATCHET_TASK_FILE: fx.taskFile }), 'RATCHET_ROLE is not set, not "worker": the plugin acts only in worker runs')
    assert.equal(lib.loadTask(fx.env).taskId, 'T0001', 'the same file loads in a worker run')

    // Nothing is opened outside a worker run: a FIFO named by RATCHET_TASK_FILE would otherwise block the load.
    const fifo = join(fx.dir, 'pipe.json')
    execFileSync('mkfifo', [fifo])
    assert.equal(lib.loadTask({ RATCHET_TASK_FILE: fifo, RATCHET_ROLE: 'verifier' }), null)
    // An unset or blank task file is reported as such whatever the role.
    assert.equal(lib.inertReason({ RATCHET_ROLE: 'verifier' }), 'RATCHET_TASK_FILE is not set')
    assert.equal(lib.inertReason({ RATCHET_ROLE: 'worker', RATCHET_TASK_FILE: ' ' }), 'RATCHET_TASK_FILE is not set')
    assert.equal(lib.ROLE_ENV, 'RATCHET_ROLE')
    assert.equal(lib.WORKER_ROLE, 'worker')
  })

  test('returns the task with every documented field', () => {
    const fx = fixture({ env: { CI: '1' }, checks: [{ id: 'check', cmd: 'npm test', timeoutSec: 300 }, { id: 'lint', cmd: 'npm run lint', timeoutSec: 1.5 }] })
    const task = fx.task
    assert.equal(task.taskId, 'T0001')
    assert.equal(task.attempt, 1)
    assert.equal(task.cwd, fx.cwd)
    assert.deepEqual(task.checks, [{ id: 'check', cmd: 'npm test', timeoutSec: 300 }, { id: 'lint', cmd: 'npm run lint', timeoutSec: 1.5 }])
    assert.deepEqual(task.shell, ['/bin/sh', '-c'])
    assert.deepEqual(task.env, { CI: '1' })
    assert.deepEqual(task.protected, ['test/**', 'package.json'])
    assert.deepEqual(task.forbidden, ['.ratchet/**'])
    assert.equal(task.reportFile, fx.reportFile)
    assert.equal(task.maxContinuations, 3)
    assert.equal(task.outputTailChars, 4000)
    assert.deepEqual(task.undeterminedCodes, [124, 126, 127])
    assert.equal(task.taskFile, fx.taskFile)
    assert.ok(task.roots.includes(fx.cwd))
    assert.ok(task.guarded.taskFile.includes(fx.taskFile))
    assert.ok(task.guarded.reportFile.includes(fx.reportFile))
  })

  test('the task is deeply frozen', () => {
    const { task } = fixture()
    assert.ok(Object.isFrozen(task))
    assert.ok(Object.isFrozen(task.checks) && Object.isFrozen(task.checks[0]))
    assert.ok(Object.isFrozen(task.env) && Object.isFrozen(task.protected) && Object.isFrozen(task.guarded.reportFile))
    assert.throws(() => { task.maxContinuations = 99 }, TypeError)
  })

  test('applies defaults to the optional fields', () => {
    const dir = sandbox()
    const file = join(dir, 'task.json')
    writeFileSync(file, JSON.stringify({ taskId: 'T1', cwd: dir, checks: [{ id: 'check', cmd: 'true' }], reportFile: join(dir, 'report.json') }))
    const task = lib.loadTask(workerEnv(file))
    assert.equal(task.attempt, 0)
    assert.deepEqual(task.shell, ['/bin/sh', '-c'])
    assert.deepEqual(task.env, {})
    assert.deepEqual(task.protected, [])
    assert.deepEqual(task.forbidden, [])
    assert.equal(task.maxContinuations, 3)
    assert.equal(task.outputTailChars, 4000)
    assert.equal(task.checks[0].timeoutSec, 300)
    assert.deepEqual(task.undeterminedCodes, [124, 126, 127])
  })

  test('accepts an empty check list, zero caps and a custom undetermined-code list', () => {
    const { task } = fixture({ checks: [], maxContinuations: 0, outputTailChars: 0, undeterminedCodes: [2], attempt: 0 })
    assert.deepEqual(task.checks, [])
    assert.equal(task.maxContinuations, 0)
    assert.equal(task.outputTailChars, 0)
    assert.deepEqual(task.undeterminedCodes, [2])
  })

  test('ignores unknown fields', () => {
    const { task } = fixture({ somethingNew: { a: 1 } })
    assert.notEqual(task, null)
    assert.equal('somethingNew' in task, false)
  })

  const invalid = [
    ['taskId missing', { taskId: undefined }, /"taskId" must be a non-empty string/],
    ['taskId blank', { taskId: '  ' }, /"taskId"/],
    ['taskId not a string', { taskId: 7 }, /"taskId"/],
    ['attempt negative', { attempt: -1 }, /"attempt" must be an integer >= 0/],
    ['attempt not a number', { attempt: '1' }, /"attempt"/],
    ['cwd relative', { cwd: 'work' }, /"cwd" must be an absolute path/],
    ['cwd missing', { cwd: undefined }, /"cwd"/],
    ['reportFile relative', { reportFile: 'report.json' }, /"reportFile" must be an absolute path/],
    ['reportFile missing', { reportFile: undefined }, /"reportFile"/],
    ['checks not a list', { checks: { id: 'check' } }, /"checks" must be a list/],
    ['checks missing', { checks: undefined }, /"checks" must be a list/],
    ['check not an object', { checks: ['npm test'] }, /checks\[0\] must be an object/],
    ['check id blank', { checks: [{ id: '', cmd: 'true', timeoutSec: 1 }] }, /checks\[0\]\.id/],
    ['check cmd blank', { checks: [{ id: 'check', cmd: ' ', timeoutSec: 1 }] }, /checks\[0\]\.cmd/],
    ['check timeout zero', { checks: [{ id: 'check', cmd: 'true', timeoutSec: 0 }] }, /checks\[0\]\.timeoutSec must be a number > 0/],
    ['check timeout negative', { checks: [{ id: 'check', cmd: 'true', timeoutSec: -5 }] }, /timeoutSec/],
    ['check timeout not a number', { checks: [{ id: 'check', cmd: 'true', timeoutSec: '5' }] }, /timeoutSec/],
    ['second check invalid', { checks: [{ id: 'a', cmd: 'true', timeoutSec: 1 }, { id: 'b', cmd: 'true', timeoutSec: -1 }] }, /checks\[1\]\.timeoutSec/],
    ['shell empty', { shell: [] }, /"shell" must be a non-empty list/],
    ['shell with an empty word', { shell: ['/bin/sh', ''] }, /"shell"/],
    ['shell a string', { shell: '/bin/sh -c' }, /"shell"/],
    ['env value not a string', { env: { A: 1 } }, /"env" must map names to strings/],
    ['env a list', { env: ['A=1'] }, /"env"/],
    ['protected with an empty glob', { protected: [''] }, /"protected" must be a list of non-empty strings/],
    ['protected a string', { protected: 'test/**' }, /"protected"/],
    ['forbidden with a number', { forbidden: [1] }, /"forbidden" must be a list of non-empty strings/],
    ['maxContinuations negative', { maxContinuations: -1 }, /"maxContinuations" must be an integer >= 0/],
    ['maxContinuations fractional', { maxContinuations: 1.5 }, /"maxContinuations"/],
    ['outputTailChars negative', { outputTailChars: -1 }, /"outputTailChars" must be an integer >= 0/],
    ['undeterminedCodes not integers', { undeterminedCodes: ['x'] }, /"undeterminedCodes" must be a list of integers/],
  ]
  for (const [label, overrides, pattern] of invalid) {
    test(`is inert for an invalid task file: ${label}`, () => {
      const fx = fixture(overrides)
      assert.equal(fx.task, null)
      assert.match(lib.inertReason(fx.env), pattern)
    })
  }

  test('reports every problem at once', () => {
    const fx = fixture({ taskId: '', cwd: 'rel', maxContinuations: -1 })
    const reason = lib.inertReason(fx.env)
    assert.match(reason, /"taskId"/)
    assert.match(reason, /"cwd"/)
    assert.match(reason, /"maxContinuations"/)
  })

  test('resolves a relative RATCHET_TASK_FILE against the process directory and reads process.env by default', () => {
    const fx = fixture()
    const task = lib.loadTask(workerEnv(relative(process.cwd(), fx.taskFile)))
    assert.equal(task.taskFile, fx.taskFile)
    const saved = { file: process.env.RATCHET_TASK_FILE, role: process.env.RATCHET_ROLE }
    try {
      process.env.RATCHET_TASK_FILE = fx.taskFile
      process.env.RATCHET_ROLE = 'worker'
      assert.equal(lib.loadTask().taskId, 'T0001')
      assert.equal(lib.inertReason(), '')
      process.env.RATCHET_ROLE = 'auditor'
      assert.equal(lib.loadTask(), null)
      process.env.RATCHET_ROLE = 'worker'
      delete process.env.RATCHET_TASK_FILE
      assert.equal(lib.loadTask(), null)
    } finally {
      restoreEnv('RATCHET_TASK_FILE', saved.file)
      restoreEnv('RATCHET_ROLE', saved.role)
    }
  })

  test('normalizeTask works without a task-file path', () => {
    const dir = sandbox()
    const { task, problem } = lib.normalizeTask({ taskId: 'T1', cwd: dir, checks: [], reportFile: join(dir, 'r.json') })
    assert.equal(problem, null)
    assert.equal(task.taskFile, null)
    assert.deepEqual(task.guarded.taskFile, [])
  })
})

// ---- write guard -----------------------------------------------------------------------------

describe('guardWrite', () => {
  test('allows a path that no rule covers', () => {
    const { task, cwd } = fixture()
    assert.deepEqual(lib.guardWrite(task, join(cwd, 'src', 'a.js')), { allow: true })
    assert.deepEqual(lib.guardWrite(task, join(cwd, 'tests', 'a.js')), { allow: true })
    assert.deepEqual(lib.guardWrite(task, join(cwd, 'src', 'package.json')), { allow: true })
  })

  test('denies a protected path with a message naming the contract, the path and the glob', () => {
    const { task, cwd } = fixture()
    const verdict = lib.guardWrite(task, join(cwd, 'test', 'unit', 'a.test.js'))
    assert.deepEqual(Object.keys(verdict).sort(), ['allow', 'message'])
    assert.equal(verdict.allow, false)
    assert.match(verdict.message, /protected by the task contract/)
    assert.match(verdict.message, /"test\/unit\/a\.test\.js"/)
    assert.match(verdict.message, /"test\/\*\*"/)
    assert.match(verdict.message, /ratchet_report/)
    assert.equal(lib.guardWrite(task, join(cwd, 'package.json')).allow, false)
  })

  test('denies a forbidden path, and forbidden is named before protected', () => {
    const { task, cwd } = fixture({ protected: ['**'], forbidden: ['.ratchet/**'] })
    const verdict = lib.guardWrite(task, join(cwd, '.ratchet', 'state.json'))
    assert.equal(verdict.allow, false)
    assert.match(verdict.message, /forbidden path under the task contract/)
    assert.match(verdict.message, /"\.ratchet\/\*\*"/)
    assert.match(lib.guardWrite(task, join(cwd, 'src', 'a.js')).message, /protected by the task contract/)
  })

  test('denies the task file and the report file', () => {
    const { task, taskFile, reportFile } = fixture()
    const forTask = lib.guardWrite(task, taskFile)
    assert.equal(forTask.allow, false)
    assert.match(forTask.message, /task file is supervisor input under the task contract/)
    assert.equal(existsSync(reportFile), false)
    const forReport = lib.guardWrite(task, reportFile)
    assert.equal(forReport.allow, false)
    assert.match(forReport.message, /task contract/)
    assert.match(forReport.message, /ratchet_report/)
  })

  test('allows other files of the I/O directory and paths outside the working directory', () => {
    const { task, io, dir } = fixture()
    assert.deepEqual(lib.guardWrite(task, join(io, 'notes.txt')), { allow: true })
    assert.deepEqual(lib.guardWrite(task, join(dir, 'elsewhere', 'test', 'a.js')), { allow: true })
    assert.deepEqual(lib.guardWrite(task, '/tmp/test/a.js'), { allow: true })
  })

  test('recognises the report file under another letter case only where the platform ignores case', () => {
    const { task, io } = fixture()
    const shouted = join(io, 'REPORT.JSON')
    assert.equal(lib.guardWrite(task, shouted).allow, !['darwin', 'win32'].includes(process.platform))
  })

  test('judges the path after resolving .. segments and relative spellings', () => {
    const { task, cwd } = fixture()
    assert.equal(lib.guardWrite(task, join(cwd, 'src') + '/../test/a.js').allow, false)
    assert.equal(lib.guardWrite(task, 'test/a.js').allow, false)
    assert.deepEqual(lib.guardWrite(task, 'src/a.js'), { allow: true })
  })

  test('matches when the task names its directory through a symlink', () => {
    const dir = sandbox()
    const real = join(dir, 'real')
    mkdirSync(join(real, 'test'), { recursive: true })
    symlinkSync(real, join(dir, 'link'))
    const { task } = lib.normalizeTask({
      taskId: 'T1', cwd: join(dir, 'link'), checks: [], protected: ['test/**'], reportFile: join(dir, 'link', 'io-report.json'),
    }, join(dir, 'task.json'))
    assert.deepEqual(task.roots, [join(dir, 'link'), real])
    assert.equal(lib.guardWrite(task, join(real, 'test', 'a.js')).allow, false)
    assert.equal(lib.guardWrite(task, join(dir, 'link', 'test', 'a.js')).allow, false)
    assert.equal(lib.guardWrite(task, join(real, 'io-report.json')).allow, false)
  })

  test('allows the working directory itself, an empty path and a non-string path', () => {
    const { task, cwd } = fixture({ protected: ['**'] })
    assert.deepEqual(lib.guardWrite(task, cwd), { allow: true })
    assert.deepEqual(lib.guardWrite(task, ''), { allow: true })
    assert.deepEqual(lib.guardWrite(task, undefined), { allow: true })
    assert.deepEqual(lib.guardWrite(null, '/a/b'), { allow: true })
  })

  test('works for a plain object of the task-file shape', () => {
    const task = { cwd: '/repo', protected: ['test/**'], forbidden: ['.ratchet/**'], reportFile: '/io/report.json' }
    assert.equal(lib.guardWrite(task, '/repo/test/a.js').allow, false)
    assert.equal(lib.guardWrite(task, '/repo/.ratchet/x').allow, false)
    assert.equal(lib.guardWrite(task, '/io/report.json').allow, false)
    assert.deepEqual(lib.guardWrite(task, '/repo/src/a.js'), { allow: true })
    assert.equal(lib.guardWrite({ ...task, taskFile: '/io/task.json' }, '/io/task.json').allow, false)
    assert.deepEqual(lib.guardWrite({ cwd: '/repo' }, '/repo/test/a.js'), { allow: true })
  })

  test('keeps the message short and well-formed for an odd path', () => {
    const { task, cwd } = fixture()
    const long = lib.guardWrite(task, join(cwd, 'test', 'x'.repeat(1000)))
    assert.equal(long.allow, false)
    assert.ok(long.message.length < 700, String(long.message.length))
    assert.match(long.message, /x{200}…" is protected/)
    const odd = lib.guardWrite(task, join(cwd, 'test', 'a\ud83db.js'))
    assert.equal(odd.allow, false)
    assert.match(odd.message, /"test\/a�b\.js"/)
    assert.deepEqual(JSON.parse(JSON.stringify(odd.message)), odd.message)
  })

  test('takes the process directory as the root when the task names none', () => {
    const task = { protected: ['test/**'] }
    assert.equal(lib.guardWrite(task, join(process.cwd(), 'test', 'a.js')).allow, false)
    assert.equal(lib.guardWrite(task, 'test/a.js').allow, false)
    assert.deepEqual(lib.guardWrite(task, join(process.cwd(), 'src', 'a.js')), { allow: true })
    assert.equal(lib.guardWrite({ cwd: '', protected: ['test/**'] }, 'test/a.js').allow, false)
  })
})

describe('write targets', () => {
  const PATCH = [
    '*** Begin Patch',
    '*** Add File: src/new.js',
    '+export const a = 1',
    '+*** Add File: not/a/header.js',
    '*** Delete File: test/old.test.js',
    '*** Update File: src/a.js',
    '*** Move to: test/moved.js',
    '@@',
    '-old',
    '+new',
    ' *** Add File: context/line.js',
    '*** Update File: src/a.js',
    '@@',
    '-x',
    '+y',
    '*** End Patch',
  ].join('\n')

  test('patchPaths lists added, deleted, updated files and move destinations once each', () => {
    assert.deepEqual(lib.patchPaths(PATCH), ['src/new.js', 'test/old.test.js', 'src/a.js', 'test/moved.js'])
  })

  test('patchPaths trims headers as the Harness parser does', () => {
    assert.deepEqual(lib.patchPaths('*** Begin Patch\r\n   *** Add File: a.js   \r\n+x\r\n*** End Patch'), ['a.js'])
    assert.deepEqual(lib.patchPaths('*** Update File: a.js\n  *** Delete File: b.js\n*** Delete File: c.js'), ['a.js', 'c.js'])
    assert.deepEqual(lib.patchPaths('*** Delete File: b.js\n*** Move to: c.js'), ['b.js'])
    assert.deepEqual(lib.patchPaths('*** Add File: \n*** Add File:    '), [])
  })

  test('patchPaths trims the Unicode White_Space set the Harness parser trims, U+0085 included, and not U+FEFF', () => {
    // dsh-fs-patch trims /\p{White_Space}/u. String#trim leaves U+0085 (NEL) in place and removes U+FEFF,
    // so a guard built on it misses a NEL-led header the Harness applies.
    const NEL = '\u0085'
    assert.deepEqual(lib.patchPaths(`*** Begin Patch\n${NEL}*** Update File: test/a.test.js\n@@\n-a\n+b\n*** End Patch`), ['test/a.test.js'])
    assert.deepEqual(lib.patchPaths(`*** Begin Patch\n*** Update File: contract/check.test.mjs${NEL}\n@@\n-a\n+b\n*** End Patch`), ['contract/check.test.mjs'])
    assert.deepEqual(lib.patchPaths(`*** Begin Patch\n*** Update File: src/a.js\n*** Move to: test/moved.js${NEL}\n@@\n-a\n+b\n*** End Patch`), ['src/a.js', 'test/moved.js'])
    assert.deepEqual(lib.patchPaths(`*** Begin Patch\n*** Add File: src/n.js\n+x\n${NEL}*** Delete File: test/a.test.js${NEL}\n*** End Patch`), ['src/n.js', 'test/a.test.js'])
    // Inside an update section only the end is trimmed, as before: a NEL-led line there is no header for
    // the Harness either (it rejects the line as neither context, added nor removed).
    assert.deepEqual(lib.patchPaths(`*** Update File: a.js\n${NEL}*** Delete File: b.js`), ['a.js'])
    // U+FEFF is not White_Space: the Harness keeps it, and so does the guard.
    assert.deepEqual(lib.patchPaths('*** Begin Patch\n﻿*** Delete File: test/a.test.js\n*** End Patch'), [])
    assert.deepEqual(lib.patchPaths('*** Begin Patch\n*** Delete File: test/a.test.js﻿\n*** End Patch'), ['test/a.test.js﻿'])
    assert.deepEqual(lib.patchPaths('*** Add File: ﻿'), ['﻿'], 'a path the Harness writes is judged even when String#trim would blank it')
    // Every White_Space code point, before and after a header.
    for (let cp = 0; cp <= 0xffff; cp++) {
      const space = String.fromCharCode(cp)
      if (!/\p{White_Space}/u.test(space) || space === '\n') continue
      const label = `U+${cp.toString(16).padStart(4, '0')}`
      assert.deepEqual(lib.patchPaths(`*** Begin Patch\n${space}*** Delete File: test/a.test.js${space}\n*** End Patch`), ['test/a.test.js'], label)
      assert.deepEqual(lib.patchPaths(`*** Begin Patch\n*** Update File: src/a.js\n*** Move to: test/m.js${space}${space}\n@@\n-a\n+b\n*** End Patch`), ['src/a.js', 'test/m.js'], label)
    }
  })

  test('patchPaths stays linear on a long run of whitespace', () => {
    const line = `*** Delete File: a.js${' '.repeat(200_000)}x${'\u0085'.repeat(200_000)}`
    const started = performance.now()
    assert.deepEqual(lib.patchPaths(`${' '.repeat(200_000)}${line}`), [`a.js${' '.repeat(200_000)}x`])
    assert.ok(performance.now() - started < 2000)
  })

  test('patchPaths returns nothing for a non-string', () => {
    assert.deepEqual(lib.patchPaths(undefined), [])
    assert.deepEqual(lib.patchPaths({ input: 'x' }), [])
  })

  test('writeTargets reads file_path for write and edit, and the patch body for apply_patch', () => {
    assert.deepEqual(lib.writeTargets('write', { file_path: 'a.js', content: 'x' }), ['a.js'])
    assert.deepEqual(lib.writeTargets('edit', { file_path: '/abs/a.js', old_string: 'a', new_string: 'b' }), ['/abs/a.js'])
    assert.deepEqual(lib.writeTargets('apply_patch', { input: PATCH }), ['src/new.js', 'test/old.test.js', 'src/a.js', 'test/moved.js'])
  })

  test('writeTargets returns nothing for other tools and for arguments the tool will reject', () => {
    assert.deepEqual(lib.writeTargets('read', { file_path: 'a.js' }), [])
    assert.deepEqual(lib.writeTargets('bash', { command: 'rm -rf test' }), [])
    assert.deepEqual(lib.writeTargets('write', { file_path: '  ' }), [])
    assert.deepEqual(lib.writeTargets('write', { file_path: 3 }), [])
    assert.deepEqual(lib.writeTargets('write', '{"file_path": "a.js"'), [])
    assert.deepEqual(lib.writeTargets('write', null), [])
    assert.deepEqual(lib.writeTargets('write', ['a.js']), [])
    assert.deepEqual(lib.writeTargets('apply_patch', { input: 7 }), [])
  })

  test('the guarded tool names are write, edit and apply_patch', () => {
    assert.deepEqual([...lib.WRITE_TOOLS], ['write', 'edit', 'apply_patch'])
  })
})

describe('checkCommandCall', () => {
  const task = { checks: [{ id: 'check', cmd: 'npx playwright test tests/contract/c08.spec.ts' }], deniedCommands: [
    { pattern: 'npm run build && npx playwright test --reporter=list --retries=2', reason: 'it is the regression command' },
    { pattern: 'playwright test(?![^;&|]*\\.spec\\.)', reason: 'a whole-suite run' },
  ] }
  test('denies the regression command and whole-suite runs, with the reason and the task check', () => {
    const v = lib.checkCommandCall(task, 'bash', { command: 'export PORT=1;  npm run build &&   npx playwright test --reporter=list --retries=2 2>&1 | tail' })
    assert.equal(v.allow, false)
    assert.match(v.message, /regression command/)
    assert.match(v.message, /c08\.spec\.ts/)
    assert.equal(lib.checkCommandCall(task, 'bash', { command: 'npx playwright test --project=mobile' }).allow, false)
  })
  test('allows a named spec, other commands, other tools, and a task without denied commands', () => {
    assert.deepEqual(lib.checkCommandCall(task, 'bash', { command: 'npx playwright test tests/contract/c08.spec.ts --project=desktop' }), { allow: true })
    assert.deepEqual(lib.checkCommandCall(task, 'bash', { command: 'npm run build' }), { allow: true })
    assert.deepEqual(lib.checkCommandCall(task, 'read', { command: 'npx playwright test' }), { allow: true })
    assert.deepEqual(lib.checkCommandCall({ checks: [] }, 'bash', { command: 'npx playwright test' }), { allow: true })
    assert.deepEqual(lib.checkCommandCall({ deniedCommands: [{ pattern: '(' }] }, 'bash', { command: 'x' }), { allow: true }, 'a bad pattern is skipped')
  })
  test('lets the task\'s own check through only an entry that says so (the suite\'s, when the project selects: ratchet FLOW.md F11.8)', () => {
    const cmd = 'node test/run.mjs'
    const suite = { pattern: 'node test/run\\.mjs', reason: 'it is the regression command' }
    const selecting = { checks: [{ id: 'check', cmd }], deniedCommands: [{ ...suite, ownCheck: true }, { pattern: 'git push', reason: 'the operator forbids it' }] }
    assert.deepEqual(lib.checkCommandCall(selecting, 'bash', { command: 'node  test/run.mjs' }), { allow: true })
    assert.equal(lib.checkCommandCall(selecting, 'bash', { command: 'node test/run.mjs --all' }).allow, false, 'other suite runs are still refused')
    assert.equal(lib.checkCommandCall({ checks: [{ id: 'check', cmd }], deniedCommands: [suite] }, 'bash', { command: cmd }).allow, false, 'without a selector the suite is the supervisor\'s, own check or not')
    const push = { checks: [{ id: 'check', cmd: 'git push origin x' }], deniedCommands: [{ ...suite, ownCheck: true }, { pattern: 'git push', reason: 'the operator forbids it' }] }
    assert.equal(lib.checkCommandCall(push, 'bash', { command: 'git push origin x' }).allow, false, 'never past the operator\'s list')
  })
})

describe('the task file the supervisor writes', () => {
  // The supervisor's `pluginTaskFile` (ratchet/src/brief.mjs) and this plugin's `normalizeTask` are the two
  // ends of one contract. A field one end writes and the other drops is a guard that silently does nothing.
  const TASK = {
    id: 'T0007',
    check: { cmd: 'node test/check.mjs', timeoutSec: 60 },
    extraChecks: [],
    protected: ['test/**'],
    scope: ['src/**'],
    contract: { commit: 'abc', files: ['test/check.mjs'] },
  }

  async function written(configChange = {}) {
    const { pluginTaskFile } = await import('../../ratchet/src/brief.mjs')
    const { DEFAULTS } = await import('../../ratchet/src/config.mjs')
    const config = {
      ...DEFAULTS,
      project: { ...DEFAULTS.project, regression: { ...DEFAULTS.project.regression, cmd: 'npm test' } },
      limits: { ...DEFAULTS.limits, workerDeniedCommands: [{ pattern: 'playwright test(?![^;&|]*\\.spec\\.)', reason: 'a whole-suite run' }] },
      ...configChange,
    }
    const dir = sandbox()
    const { trespassRules } = await import('../../ratchet/src/monitor.mjs')
    const cwd = join(dir, 'work')
    const trespass = trespassRules({ config, stateDir: join(dir, 'repo', '.ratchet'), repo: join(dir, 'repo') }, { cwd, ioDir: join(dir, 'io') })
    return pluginTaskFile({ config, task: TASK, attempt: 1, cwd, reportFile: join(dir, 'io', 'report.json'), trespass })
  }

  test('every field pluginTaskFile writes is kept by normalizeTask', async () => {
    const file = await written()
    const { task, problem } = lib.normalizeTask(JSON.parse(JSON.stringify(file)), '/io/task.json')
    assert.equal(problem, null)
    for (const key of Object.keys(file)) assert.ok(Object.hasOwn(task, key), `normalizeTask drops "${key}"`)
    assert.deepEqual(task.deniedCommands, file.deniedCommands)
  })

  test('the budget after a pass and the limits a notice speaks of reach the plugin (ratchet QUALITY.md Q14)', async () => {
    const { DEFAULTS } = await import('../../ratchet/src/config.mjs')
    const off = lib.normalizeTask(JSON.parse(JSON.stringify(await written())), '/io/task.json').task
    assert.deepEqual([off.afterPassCalls, off.nudges], [0, null])
    const file = await written({ plugin: { ...DEFAULTS.plugin, afterPassCalls: 8, nudges: true } })
    const on = lib.normalizeTask(JSON.parse(JSON.stringify(file)), '/io/task.json').task
    assert.equal(on.afterPassCalls, 8)
    assert.deepEqual(on.nudges, { identicalCalls: DEFAULTS.monitor.identicalCallKillAt, attemptSeconds: DEFAULTS.limits.attemptSeconds })
  })

  test('the deny list of a loaded task file reaches the command guard', async () => {
    const file = await written()
    const { task } = lib.normalizeTask(JSON.parse(JSON.stringify(file)), '/io/task.json')
    const regression = lib.checkCommandCall(task, 'bash', { command: 'npm   test' })
    assert.equal(regression.allow, false)
    assert.match(regression.message, /regression command/)
    assert.equal(lib.checkCommandCall(task, 'bash', { command: 'npx playwright test' }).allow, false)
    assert.deepEqual(lib.checkCommandCall(task, 'bash', { command: 'node test/check.mjs' }), { allow: true })
  })

  test('a mounted plugin refuses a denied shell command before it runs', async (t) => {
    const fx = fixture({ deniedCommands: [{ pattern: 'npm test', reason: 'it is the regression command' }] })
    const m = mount(t, fx.taskFile)
    let ran = false
    const verdict = await m.preExecute({ name: 'bash', arguments: { command: 'npm test' } }, () => { ran = true; return 'ran' })
    assert.equal(verdict.kind, 'deny')
    assert.match(verdict.reason, /regression command/)
    assert.equal(ran, false)
    assert.equal(await m.preExecute({ name: 'bash', arguments: { command: 'ls' } }, () => 'ran'), 'ran')
  })

  test('a task file without a deny list loads with an empty one; a malformed one is refused', () => {
    assert.deepEqual(fixture().task.deniedCommands, [])
    for (const bad of ['npm test', [{ reason: 'no pattern' }], [{ pattern: '' }], [{ pattern: 'x', reason: 3 }], ['npm test']]) {
      const fx = fixture({ deniedCommands: bad })
      assert.equal(fx.task, null, JSON.stringify(bad))
      assert.match(lib.inertReason(fx.env), /"deniedCommands" must be a list of \{ pattern, reason \}/)
    }
  })

  test('a writable glob lets the worker write under a protected glob; forbidden still wins', () => {
    // ratchet QUALITY.md Q2: a test steward's task file names the test files it may write.
    const fx = fixture({ protected: ['test/**', 'package.json'], writable: ['test/**'], forbidden: ['test/secret/**'] })
    assert.deepEqual(fx.task.writable, ['test/**'])
    assert.deepEqual(lib.guardWrite(fx.task, join(fx.cwd, 'test', 'new.test.mjs')), { allow: true })
    assert.equal(lib.guardWrite(fx.task, join(fx.cwd, 'package.json')).allow, false, 'protected and not writable')
    assert.equal(lib.guardWrite(fx.task, join(fx.cwd, 'test', 'secret', 'x.mjs')).allow, false, 'forbidden wins over writable')
    const plain = fixture()
    assert.deepEqual(plain.task.writable, [])
    assert.equal(lib.guardWrite(plain.task, join(plain.cwd, 'test', 'new.test.mjs')).allow, false, 'without the exemption a protected glob refuses')
    assert.equal(fixture({ writable: 'test/**' }).task, null, 'a malformed list is an unusable task file')
  })

  test('the scope guard refuses a write outside the scope when it is made, and names the scratch directory', () => {
    // ratchet QUALITY.md Q9.
    const dir = sandbox()
    const fx = fixture({ protected: ['test/**'], scope: ['src/**', 'docs/notes.md'], scratchDir: join(dir, 'scratch') })
    assert.deepEqual(fx.task.scope, ['src/**', 'docs/notes.md'])
    assert.equal(fx.task.scratchDir, join(dir, 'scratch'))
    assert.deepEqual(lib.guardWrite(fx.task, join(fx.cwd, 'src', 'a.js')), { allow: true })
    assert.deepEqual(lib.guardWrite(fx.task, join(fx.cwd, 'docs', 'notes.md')), { allow: true })
    const outside = lib.guardWrite(fx.task, join(fx.cwd, 'probe.mjs'))
    assert.equal(outside.allow, false)
    assert.match(outside.message, /"probe\.mjs" is outside the scope of this task \(src\/\*\*, docs\/notes\.md\)/)
    assert.match(outside.message, /RATCHET_SCRATCH \(.*scratch\), which is not part of your change/)
    assert.match(lib.guardWrite(fx.task, join(fx.cwd, 'test', 'a.js')).message, /is protected by the task contract/, 'protected is said first')
    assert.deepEqual(lib.guardWrite(fx.task, join(dir, 'scratch', 'probe.mjs')), { allow: true }, 'a path outside the working directory is not the guard\'s business')
  })

  test('without a scope in the task file nothing is refused for scope; a steward\'s writable files pass the guard', () => {
    const plain = fixture()
    assert.deepEqual([plain.task.scope, plain.task.scratchDir], [[], ''])
    assert.deepEqual(lib.guardWrite(plain.task, join(plain.cwd, 'anything.mjs')), { allow: true })
    const steward = fixture({ protected: ['test/**'], scope: ['test/**'], writable: ['test/**'] })
    assert.deepEqual(lib.guardWrite(steward.task, join(steward.cwd, 'test', 'new.test.mjs')), { allow: true })
    assert.equal(lib.guardWrite(steward.task, join(steward.cwd, 'src', 'a.js')).allow, false)
    assert.equal(fixture({ scope: 'src/**' }).task, null)
    assert.equal(fixture({ scratchDir: 'relative/dir' }).task, null)
  })

  test('the loaded deny list is frozen', () => {
    const { task } = fixture({ deniedCommands: [{ pattern: 'a', reason: 'b' }] })
    assert.ok(Object.isFrozen(task.deniedCommands) && Object.isFrozen(task.deniedCommands[0]))
  })

  test('the supervisor\'s trespass rules reach the refusal, and name its paths only by digest (ratchet FLOW.md F23)', async () => {
    const file = await written()
    const repo = join(dirname(file.cwd), 'repo')
    assert.ok(!JSON.stringify(file).includes(repo), 'neither the repository nor the state directory inside it in plain text')
    const { task, problem } = lib.normalizeTask(JSON.parse(JSON.stringify(file)), '/io/task.json')
    assert.equal(problem, null)
    assert.deepEqual(task.trespass, file.trespass)
    for (const named of [`${repo}/src/a.mjs`, `${repo}/.ratchet/heldout/T0007/V1/probe.mjs`]) {
      const verdict = lib.checkTrespassCall(task, { file_path: named })
      assert.equal(verdict.allow, false, named)
      assert.ok(verdict.message.includes(file.cwd))
    }
    assert.deepEqual(lib.checkTrespassCall(task, { file_path: join(file.cwd, 'src', 'a.mjs') }), { allow: true })
    const { DEFAULTS } = await import('../../ratchet/src/config.mjs')
    const off = await written({ monitor: { ...DEFAULTS.monitor, trespass: false } })
    assert.equal(off.trespass, null, 'monitor.trespass false: no refusal either')
    assert.deepEqual(lib.checkTrespassCall(lib.normalizeTask(off, '/io/task.json').task, { file_path: `${repo}/src/a.mjs` }), { allow: true })
  })
})

describe('the trespass refusal (ratchet FLOW.md F23)', () => {
  /** The documented digest of a path: SHA-256 of its NFC, lower-case spelling, in hex. */
  const digest = path => createHash('sha256').update(path.normalize('NFC').toLowerCase()).digest('hex')
  const REFUSED = 'ratchet: refused (trespass)'

  /** A task file whose rules hide a repository beside the worker's directory, and its state directory. */
  function refusing() {
    const fx = fixture()
    const repo = join(fx.dir, 'My Repo')
    const stateDir = join(repo, '.ratchet')
    const trespass = {
      allowed: [fx.cwd, fx.io],
      paths: [['the state directory', stateDir], ['the project repository', repo]].map(([label, path]) => ({ label, length: path.length, sha256: digest(path) })),
    }
    writeFileSync(fx.taskFile, JSON.stringify({ ...fx.data, trespass }))
    return { ...fx, repo, stateDir, trespass, task: lib.loadTask(fx.env) }
  }

  test('refuses a call that names the repository or the state directory, "/.ratchet" or "heldout", and tells the worker where its checkout is', () => {
    const fx = refusing()
    for (const [tool, args] of [
      ['bash', { command: `cat '${fx.repo}/src/a.mjs'` }],
      ['read', { file_path: `${fx.stateDir}/state.json` }],
      ['read', { file_path: `${fx.repo.toUpperCase()}/SRC/A.MJS` }],
      ['bash', { command: `cd "${fx.repo}" && git log` }],
      ['grep', { pattern: 'x', path: '../../.ratchet' }],
      ['bash', { command: 'find / -iname "*HeldOut*"' }],
      ['ratchet_report', { status: 'done', summary: `looked at ${fx.repo}` }],
      ['bash', `raw arguments naming ${fx.repo}/x`],
      ['edit', { edits: [{ [`${fx.repo}/key`]: 1 }] }],
    ]) {
      const verdict = lib.checkTrespassCall(fx.task, args)
      assert.equal(verdict.allow, false, `${tool} ${JSON.stringify(args)}`)
      assert.ok(verdict.message.startsWith(`${REFUSED}: `), verdict.message)
      assert.ok(verdict.message.includes(fx.cwd), 'the refusal names the worker\'s checkout')
      assert.ok(!verdict.message.toLowerCase().includes(fx.repo.toLowerCase()), 'never the path it refused')
    }
  })

  test('lets through the worker\'s own directories, other paths and plain text', () => {
    const fx = refusing()
    for (const args of [
      { file_path: join(fx.cwd, 'src', 'a.mjs') },
      { command: `cat ${join(fx.io, 'report.json')}` },
      { file_path: `${fx.repo}-old/src/a.mjs` },
      { file_path: `/mnt${fx.repo}/src` },
      { file_path: 'src/a.mjs', limit: 20, flag: true, nothing: null },
      { command: 'ls src/.ratchet-cache' },
    ]) {
      assert.deepEqual(lib.checkTrespassCall(fx.task, args), { allow: true }, JSON.stringify(args))
    }
    assert.deepEqual(lib.checkTrespassCall(fixture().task, { file_path: `${fx.repo}/src/a.mjs` }), { allow: true }, 'a task file without rules refuses nothing')
  })

  test('a mounted plugin refuses a trespassing call before it runs, before any other guard, and says so on stderr', async (t) => {
    const fx = refusing()
    const m = mount(t, fx.taskFile)
    let ran = false
    const verdict = await m.preExecute({ name: 'write', arguments: { file_path: `${fx.repo}/test/a.mjs`, content: 'x' } }, () => { ran = true; return 'ran' })
    assert.equal(verdict.kind, 'deny')
    assert.ok(verdict.reason.startsWith(`${REFUSED}: `), verdict.reason)
    assert.deepEqual(verdict.info, { ...lib.DENIAL_INFO })
    assert.equal(ran, false)
    assert.ok(m.logs.includes('[ratchet-gate] trespass refusal: denied a write call'), m.logs.join('\n'))
    assert.equal(await m.preExecute({ name: 'read', arguments: { file_path: join(fx.cwd, 'src', 'a.mjs') } }, () => 'ran'), 'ran')
  })

  test('normalizeTask keeps the rules, frozen; a task file without them has none; a malformed one is unusable', () => {
    const fx = refusing()
    assert.deepEqual(fx.task.trespass, fx.trespass)
    assert.ok(Object.isFrozen(fx.task.trespass.paths[0]))
    assert.equal(fixture().task.trespass, null)
    assert.equal(fixture({ trespass: null }).task.trespass, null)
    for (const bad of [
      'x',
      { allowed: 'x', paths: [] },
      { allowed: ['relative/dir'], paths: [] },
      { allowed: [], paths: [{ label: 'the project repository', length: 5, sha256: 'not-hex' }] },
      { allowed: [], paths: [{ label: '', length: 5, sha256: digest('/abcd') }] },
      { allowed: [], paths: [{ label: 'x', length: 0, sha256: digest('/abcd') }] },
    ]) {
      const bad1 = fixture({ trespass: bad })
      assert.equal(bad1.task, null, JSON.stringify(bad))
      assert.match(lib.inertReason(bad1.env), /"trespass" must be null or \{ allowed, paths \}/)
    }
  })
})

describe('checkWriteCall', () => {
  test('judges the path the resolver returns, not the one written', async () => {
    const { task, cwd } = fixture()
    const seen = []
    const verdict = await lib.checkWriteCall(task, 'write', { file_path: 'innocent.js' }, async (raw) => {
      seen.push(raw)
      return join(cwd, 'test', 'a.js')
    })
    assert.equal(verdict.allow, false)
    assert.deepEqual(seen, ['innocent.js'])
    assert.deepEqual(await lib.checkWriteCall(task, 'write', { file_path: 'test/a.js' }, () => join(cwd, 'src', 'a.js')), { allow: true })
  })

  test('never resolves anything for a tool that writes no file', async () => {
    const { task } = fixture()
    const resolver = () => { throw new Error('must not be called') }
    assert.deepEqual(await lib.checkWriteCall(task, 'bash', { command: 'true' }, resolver), { allow: true })
    assert.deepEqual(await lib.checkWriteCall(task, 'write', 'raw string', resolver), { allow: true })
  })

  test('falls back to the path as written when resolution fails or returns nothing usable', async () => {
    const { task } = fixture()
    const failing = async () => { throw new Error('FS_NOT_FOUND') }
    assert.equal((await lib.checkWriteCall(task, 'edit', { file_path: 'test/a.js' }, failing)).allow, false)
    assert.deepEqual(await lib.checkWriteCall(task, 'edit', { file_path: 'src/a.js' }, failing), { allow: true })
    assert.equal((await lib.checkWriteCall(task, 'write', { file_path: 'test/a.js' }, () => undefined)).allow, false)
    assert.equal((await lib.checkWriteCall(task, 'write', { file_path: 'test/a.js' }, () => '')).allow, false)
  })

  test('denies a patch whose protected header is led or trailed by U+0085, as the Harness applies it', async () => {
    const { task, cwd } = fixture({ protected: ['test/**', 'contract/check.test.mjs'] })
    const resolver = raw => join(cwd, raw)
    for (const input of [
      '*** Begin Patch\n\u0085*** Update File: test/a.test.js\n@@\n-a\n+b\n*** End Patch',
      '*** Begin Patch\n*** Update File: contract/check.test.mjs\u0085\n@@\n-a\n+b\n*** End Patch',
      '*** Begin Patch\n*** Update File: src/a.js\n*** Move to: contract/check.test.mjs\u0085\n@@\n-a\n+b\n*** End Patch',
    ]) {
      const verdict = await lib.checkWriteCall(task, 'apply_patch', { input }, resolver)
      assert.equal(verdict.allow, false, JSON.stringify(input))
    }
  })

  test('denies a patch when any of its paths is protected', async () => {
    const { task, cwd } = fixture()
    const resolver = raw => join(cwd, raw)
    const input = '*** Begin Patch\n*** Update File: src/a.js\n@@\n-a\n+b\n*** Delete File: test/a.test.js\n*** End Patch'
    const verdict = await lib.checkWriteCall(task, 'apply_patch', { input }, resolver)
    assert.equal(verdict.allow, false)
    assert.match(verdict.message, /test\/a\.test\.js/)
    const harmless = '*** Begin Patch\n*** Add File: src/b.js\n+x\n*** End Patch'
    assert.deepEqual(await lib.checkWriteCall(task, 'apply_patch', { input: harmless }, resolver), { allow: true })
  })
})

// ---- report ----------------------------------------------------------------------------------

describe('report', () => {
  test('writeReport writes the documented report document and returns exactly { ok: true }', () => {
    const { task, reportFile } = fixture()
    const result = lib.writeReport(task, {
      status: 'blocked',
      summary: ' The fixture needs a database. ',
      blocker: 'No database is reachable from the sandbox.',
      request: 'Provide DATABASE_URL.',
      resume_condition: 'A database is reachable.',
      verification: ['npm test -> 3 failures', '  '],
    })
    assert.deepEqual(result, { ok: true })
    assert.deepEqual(JSON.parse(readFileSync(reportFile, 'utf8')), {
      status: 'blocked',
      summary: 'The fixture needs a database.',
      blocker: 'No database is reachable from the sandbox.',
      request: 'Provide DATABASE_URL.',
      resumeCondition: 'A database is reachable.',
      verification: ['npm test -> 3 failures'],
    })
  })

  test('a done report needs only status and summary; absent fields are written empty', () => {
    const { task, reportFile } = fixture()
    assert.deepEqual(lib.writeReport(task, { status: 'done', summary: 'Implemented clamp.' }), { ok: true })
    assert.deepEqual(JSON.parse(readFileSync(reportFile, 'utf8')), {
      status: 'done', summary: 'Implemented clamp.', blocker: '', request: '', resumeCondition: '', verification: [],
    })
  })

  test('a later report replaces the earlier one and leaves no temporary file', () => {
    const { task, reportFile, io } = fixture()
    assert.deepEqual(lib.writeReport(task, { status: 'blocked', summary: 's', blocker: 'b' }), { ok: true })
    assert.deepEqual(lib.writeReport(task, { status: 'done', summary: 'second' }), { ok: true })
    assert.equal(JSON.parse(readFileSync(reportFile, 'utf8')).summary, 'second')
    assert.deepEqual(readdirSync(io).sort(), ['report.json', 'task.json'])
  })

  test('creates the report directory when it is missing', () => {
    const fx = fixture()
    const deep = join(fx.io, 'a', 'b', 'report.json')
    const { task } = lib.normalizeTask({ ...fx.data, reportFile: deep }, fx.taskFile)
    assert.deepEqual(lib.writeReport(task, { status: 'done', summary: 's' }), { ok: true })
    assert.equal(JSON.parse(readFileSync(deep, 'utf8')).status, 'done')
  })

  const rejected = [
    ['arguments not an object', 'status: done', /must be an object/],
    ['arguments null', null, /must be an object/],
    ['arguments a list', ['done'], /must be an object/],
    ['status missing', { summary: 's' }, /"status" must be "done" or "blocked"/],
    ['status unknown', { status: 'finished', summary: 's' }, /"status" must be "done" or "blocked"/],
    ['status not a string', { status: true, summary: 's' }, /"status"/],
    ['summary missing', { status: 'done' }, /"summary" is required/],
    ['summary blank', { status: 'done', summary: '   ' }, /"summary" is required/],
    ['summary not a string', { status: 'done', summary: 5 }, /"summary" must be a string/],
    ['blocked without blocker', { status: 'blocked', summary: 's' }, /"blocker" is required when status is "blocked"/],
    ['blocked with blank blocker', { status: 'blocked', summary: 's', blocker: ' ' }, /"blocker" is required/],
    ['blocker not a string', { status: 'blocked', summary: 's', blocker: {} }, /"blocker" must be a string/],
    ['request not a string', { status: 'done', summary: 's', request: 1 }, /"request" must be a string/],
    ['resume_condition not a string', { status: 'done', summary: 's', resume_condition: [] }, /"resume_condition" must be a string/],
    ['summary too long', { status: 'done', summary: 'x'.repeat(20_001) }, /"summary" is too long/],
    ['verification not a list', { status: 'done', summary: 's', verification: { cmd: 'x' } }, /"verification" must be a list of strings/],
    ['verification with a non-string', { status: 'done', summary: 's', verification: ['a', 1] }, /"verification" must be a list of strings/],
    ['verification too many', { status: 'done', summary: 's', verification: Array.from({ length: 101 }, (_, i) => `c${i}`) }, /too many entries/],
    ['verification entry too long', { status: 'done', summary: 's', verification: ['x'.repeat(2001)] }, /entry is too long/],
  ]
  for (const [label, args, pattern] of rejected) {
    test(`writeReport rejects: ${label}`, () => {
      const { task, reportFile } = fixture()
      const result = lib.writeReport(task, args)
      assert.deepEqual(Object.keys(result).sort(), ['error', 'ok'])
      assert.equal(result.ok, false)
      assert.match(result.error, pattern)
      assert.equal(existsSync(reportFile), false)
    })
  }

  test('validateReport is lenient about case, spacing, a single verification string and the camelCase alias', () => {
    const checked = lib.validateReport({
      status: ' BLOCKED ', summary: 's', blocker: 'b', resumeCondition: 'later', verification: 'npm test', request: null, extra: 'ignored',
    })
    assert.deepEqual(checked, {
      ok: true,
      report: { status: 'blocked', summary: 's', blocker: 'b', request: '', resumeCondition: 'later', verification: ['npm test'] },
    })
    assert.equal(lib.validateReport({ status: 'done', summary: 's', resume_condition: 'snake', resumeCondition: 'camel' }).report.resumeCondition, 'snake')
  })

  test('writeReport fails cleanly when the task has no usable report file or the file cannot be written', () => {
    assert.deepEqual(lib.writeReport({}, { status: 'done', summary: 's' }), { ok: false, error: 'this task has no report file' })
    assert.deepEqual(lib.writeReport(undefined, { status: 'done', summary: 's' }), { ok: false, error: 'this task has no report file' })
    assert.deepEqual(lib.writeReport({ reportFile: 'relative.json' }, { status: 'done', summary: 's' }), { ok: false, error: 'this task has no report file' })
    const dir = sandbox()
    writeFileSync(join(dir, 'file'), 'not a directory')
    const result = lib.writeReport({ reportFile: join(dir, 'file', 'report.json') }, { status: 'done', summary: 's' })
    assert.equal(result.ok, false)
    assert.match(result.error, /cannot write the report file: (ENOTDIR|EEXIST)/)
    assert.deepEqual(readdirSync(dir), ['file'])
  })

  test('writeReport reports a failed rename and removes its temporary file', () => {
    const dir = sandbox()
    mkdirSync(join(dir, 'report.json'))
    writeFileSync(join(dir, 'report.json', 'occupied'), 'x')
    const result = lib.writeReport({ reportFile: join(dir, 'report.json') }, { status: 'done', summary: 's' })
    assert.equal(result.ok, false)
    assert.match(result.error, /cannot write the report file/)
    assert.deepEqual(readdirSync(dir), ['report.json'])
  })

  test('readReport returns the parsed object, or null when there is nothing usable', () => {
    const { task, reportFile } = fixture()
    assert.equal(lib.readReport(task), null)
    writeFileSync(reportFile, '{ broken')
    assert.equal(lib.readReport(task), null)
    writeFileSync(reportFile, '[1, 2]')
    assert.equal(lib.readReport(task), null)
    writeFileSync(reportFile, JSON.stringify({ status: 'done', summary: 'x'.repeat(1_000_001) }))
    assert.equal(lib.readReport(task), null)
    writeFileSync(reportFile, JSON.stringify({ status: 'done', summary: 's' }))
    assert.deepEqual(lib.readReport(task), { status: 'done', summary: 's' })
    assert.equal(lib.readReport({}), null)
    assert.equal(lib.readReport(null), null)
  })

  /**
   * Run `readReport` and then `onStop` (with a check runner that passes) on `reportFile` in a child
   * process: a blocking open(2) would freeze this test runner's own event loop, so only a child can be
   * timed out. Resolves to what the child printed, or `{ frozen: true }` when it had to be killed.
   */
  function stopGateInChild(reportFile) {
    const script = `
      const lib = await import(${JSON.stringify(new URL('../lib.js', import.meta.url).href)})
      const task = { taskId: 'T1', attempt: 1, cwd: process.cwd(), reportFile: process.env.REPORT, checks: [{ id: 'check', cmd: 'true', timeoutSec: 5 }], maxContinuations: 3 }
      let timer = false
      setTimeout(() => { timer = true }, 50)
      const report = lib.readReport(task)
      const ran = []
      const outcome = await lib.onStop(task, { continuations: 0 }, async (check) => { ran.push(check.id); return { state: 'pass' } })
      await new Promise(done => setTimeout(done, 100))
      process.stdout.write(JSON.stringify({ report, outcome, ran, timer }))
    `
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, REPORT: reportFile }, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
    })
    if (child.signal !== null) return { frozen: true, signal: child.signal }
    assert.equal(child.status, 0, child.stderr)
    return JSON.parse(child.stdout)
  }

  test('readReport counts only a regular file: a FIFO, a device, a directory or a symbolic link is no report, and never blocks', () => {
    const { reportFile, io } = fixture()
    const noReport = { report: null, outcome: { action: 'end', reason: 'pass' }, ran: ['check'], timer: true }

    // A FIFO: opening it for reading would wait for a writer that never comes.
    execFileSync('mkfifo', [reportFile])
    assert.deepEqual(stopGateInChild(reportFile), noReport, 'a FIFO at the report path')
    rmSync(reportFile)

    // A symbolic link to a FIFO, to a character device that never ends, and to a valid blocked report.
    const fifo = join(io, 'pipe')
    execFileSync('mkfifo', [fifo])
    symlinkSync(fifo, reportFile)
    assert.deepEqual(stopGateInChild(reportFile), noReport, 'a symbolic link to a FIFO')
    rmSync(reportFile)
    symlinkSync('/dev/zero', reportFile)
    assert.deepEqual(stopGateInChild(reportFile), noReport, 'a symbolic link to /dev/zero')
    rmSync(reportFile)
    const elsewhere = join(io, 'elsewhere.json')
    writeFileSync(elsewhere, JSON.stringify({ status: 'blocked', summary: 's', blocker: 'b' }))
    symlinkSync(elsewhere, reportFile)
    assert.deepEqual(stopGateInChild(reportFile), noReport, 'a symbolic link to a blocked report is not the report the tool writes')
    rmSync(reportFile)

    // A directory.
    mkdirSync(reportFile)
    assert.deepEqual(stopGateInChild(reportFile), noReport, 'a directory at the report path')
    rmSync(reportFile, { recursive: true })

    // Control: the same blocked report in a regular file ends the turn without running the check.
    writeFileSync(reportFile, JSON.stringify({ status: 'blocked', summary: 's', blocker: 'b' }))
    assert.deepEqual(stopGateInChild(reportFile), {
      report: { status: 'blocked', summary: 's', blocker: 'b' }, outcome: { action: 'end', reason: 'blocked' }, ran: [], timer: true,
    })
  })

  test('readReport accepts a report of exactly the size limit and nothing larger', () => {
    const { task, reportFile } = fixture()
    const frame = JSON.stringify({ status: 'done', summary: '' }).length
    const exact = JSON.stringify({ status: 'done', summary: 'x'.repeat(1_000_000 - frame) })
    assert.equal(Buffer.byteLength(exact), 1_000_000)
    writeFileSync(reportFile, exact)
    assert.equal(lib.readReport(task).status, 'done', 'exactly the limit is read')
    writeFileSync(reportFile, `${exact} `)
    assert.equal(lib.readReport(task), null, 'one byte over the limit is no report')
  })

  test('isBlockedReport needs status blocked and a non-empty blocker', () => {
    assert.equal(lib.isBlockedReport({ status: 'blocked', blocker: 'no database' }), true)
    assert.equal(lib.isBlockedReport({ status: 'blocked', blocker: '  ' }), false)
    assert.equal(lib.isBlockedReport({ status: 'blocked' }), false)
    assert.equal(lib.isBlockedReport({ status: 'blocked', blocker: 3 }), false)
    assert.equal(lib.isBlockedReport({ status: 'done', blocker: 'x' }), false)
    assert.equal(lib.isBlockedReport(null), false)
    assert.equal(lib.isBlockedReport(['blocked']), false)
  })

  test('reportConfirmation is short and tells a blocked worker to stop', () => {
    assert.match(lib.reportConfirmation({ status: 'blocked' }), /^Blocked report filed\. .*end your turn now\.$/)
    assert.match(lib.reportConfirmation({ status: ' DONE ' }), /^Report filed\. /)
    assert.match(lib.reportConfirmation(undefined), /^Report filed\. /)
    assert.ok(lib.reportConfirmation({ status: 'done' }).length < 200)
  })

  test('the tool schema names the documented arguments', () => {
    assert.deepEqual(Object.keys(lib.REPORT_PARAMETERS.properties), ['status', 'summary', 'blocker', 'request', 'resume_condition', 'verification'])
    assert.deepEqual([...lib.REPORT_PARAMETERS.required], ['status', 'summary'])
    assert.deepEqual([...lib.REPORT_PARAMETERS.properties.status.enum], ['done', 'blocked'])
    assert.equal(lib.REPORT_TOOL, 'ratchet_report')
  })
})

// ---- running a check -------------------------------------------------------------------------

describe('classifyExit', () => {
  const cases = [
    [{ code: 0, signal: null }, 'pass'],
    [{ code: 1, signal: null }, 'fail'],
    [{ code: 2 }, 'fail'],
    [{ code: 123 }, 'fail'],
    [{ code: 125 }, 'fail'],
    [{ code: 124 }, 'undetermined'],
    [{ code: 126 }, 'undetermined'],
    [{ code: 127 }, 'undetermined'],
    [{ code: 128 }, 'undetermined'],
    [{ code: 137 }, 'undetermined'],
    [{ code: 255 }, 'undetermined'],
    [{ code: null, signal: 'SIGKILL' }, 'undetermined'],
    [{ code: 0, signal: 'SIGTERM' }, 'undetermined'],
    [{ code: 0, timedOut: true }, 'undetermined'],
    [{ code: 1, timedOut: true }, 'undetermined'],
    [{ code: 0, aborted: true }, 'undetermined'],
    [{ code: 0, spawnError: new Error('ENOENT') }, 'undetermined'],
    [{ code: null }, 'undetermined'],
    [{ code: '0' }, 'undetermined'],
    [{}, 'undetermined'],
    [undefined, 'undetermined'],
  ]
  for (const [outcome, expected] of cases) {
    test(`${JSON.stringify(outcome, (key, value) => (value instanceof Error ? 'Error' : value))} is ${expected}`, () => {
      assert.equal(lib.classifyExit(outcome), expected)
    })
  }

  test('uses the supplied undetermined codes', () => {
    assert.equal(lib.classifyExit({ code: 2 }, [2]), 'undetermined')
    assert.equal(lib.classifyExit({ code: 127 }, [2]), 'fail')
    assert.equal(lib.classifyExit({ code: 200 }, []), 'undetermined')
    assert.equal(lib.classifyExit({ code: 0 }, [0]), 'pass')
  })

  test('falls back to the default codes when given anything but a list', () => {
    for (const odd of [undefined, null, 'x', 127, { 0: 2 }]) {
      assert.equal(lib.classifyExit({ code: 127 }, odd), 'undetermined')
      assert.equal(lib.classifyExit({ code: 2 }, odd), 'fail')
    }
  })
})

describe('checkEnv', () => {
  test('drops secret-looking and DSH_ names, keeps the rest, and puts the task environment on top', () => {
    const env = lib.checkEnv({
      PATH: '/bin', HOME: '/home/x', OPENAI_API_KEY: 'sk', My_Token: 't', DB_PASSWORD: 'p', client_secret: 's',
      DSH_HOME: '/dsh', dsh_profile: 'x', RATCHET_TASK_FILE: '/io/task.json', UNSET: undefined,
    }, { CI: '1', PATH: '/custom', NPM_TOKEN: 'explicit' })
    assert.deepEqual(env, { PATH: '/custom', HOME: '/home/x', RATCHET_TASK_FILE: '/io/task.json', CI: '1', NPM_TOKEN: 'explicit' })
  })

  test('tolerates missing inputs', () => {
    assert.deepEqual(lib.checkEnv(undefined, undefined), {})
    assert.deepEqual(lib.checkEnv({ A: '1' }, undefined), { A: '1' })
  })
})

describe('output', () => {
  test('cleanOutput removes escape sequences and control characters and normalises line ends', () => {
    assert.equal(lib.cleanOutput('\u001b[31mFAIL\u001b[0m a\r\nb\rc\u0000d\u0007\te'), 'FAIL a\nb\ncd\te')
    assert.equal(lib.cleanOutput('\u001b]0;title\u0007text\u001b[2K'), 'text')
    assert.equal(lib.cleanOutput('a\ud83db'), 'a�b')
  })

  test('tailText keeps the last characters, trimmed at the end', () => {
    assert.equal(lib.tailText('abcdef\n\n', 3), 'def')
    assert.equal(lib.tailText('abc', 10), 'abc')
    assert.equal(lib.tailText('abc', 0), '')
    assert.equal(lib.tailText(undefined, 10), '')
    assert.equal(lib.tailText('x😀', 1), '�')
  })
})

describe('killGroup', () => {
  test('refuses process ids that would address this group or every process', () => {
    for (const pid of [0, 1, -1, -500, 1.5, Number.NaN, undefined, null, '123']) {
      assert.equal(lib.killGroup(pid, 'SIGTERM'), false, String(pid))
    }
  })

  test('signals the single process where the platform has no process groups', async () => {
    const dir = sandbox()
    const pidFile = join(dir, 'pid')
    // The shell replaces itself with sleep, so the recorded pid is the process to signal.
    const pending = run(`echo $$ > "${pidFile}"; exec sleep 30`)
    assert.equal(await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== ''), true)
    const pid = Number(readFileSync(pidFile, 'utf8'))
    assert.equal(lib.killGroup(pid, 'SIGKILL', 'win32'), true)
    const { result } = await pending
    assert.equal(result.state, 'undetermined')
    assert.equal(result.signal, 'SIGKILL')
  })

  test('killGroups empties the set and reports groups that are already gone as not signalled', async () => {
    const { result } = await run('echo $$')
    const pid = Number(result.tail.trim())
    assert.ok(pid > 1)
    assert.equal(await waitFor(() => !alive(pid)), true)
    const live = new Set([pid])
    assert.equal(lib.killGroups(live), 0)
    assert.equal(live.size, 0)
  })
})

describe('runCheck', () => {
  test('exit code 0 is pass, with stdout and stderr in the tail', async () => {
    const { result } = await run('echo to-stdout; echo to-stderr >&2')
    assert.equal(result.state, 'pass')
    assert.equal(result.exitCode, 0)
    assert.equal(result.signal, null)
    assert.equal(result.timedOut, false)
    assert.equal(result.aborted, false)
    assert.equal(result.error, null)
    assert.equal(result.id, 'check')
    assert.equal(result.cmd, 'echo to-stdout; echo to-stderr >&2')
    assert.match(result.tail, /to-stdout/)
    assert.match(result.tail, /to-stderr/)
    assert.ok(Number.isInteger(result.ms) && result.ms >= 0)
  })

  test('another exit code is fail', async () => {
    const { result } = await run('echo "AssertionError: expected 2"; exit 3')
    assert.equal(result.state, 'fail')
    assert.equal(result.exitCode, 3)
    assert.match(result.tail, /AssertionError: expected 2/)
  })

  for (const code of [124, 126, 127, 128, 130, 255]) {
    test(`exit code ${code} is undetermined`, async () => {
      const { result } = await run(`exit ${code}`)
      assert.equal(result.state, 'undetermined')
      assert.equal(result.exitCode, code)
    })
  }

  test('a command that does not exist is undetermined, not a failure', async () => {
    const { result } = await run('ratchet-gate-no-such-command-xyz')
    assert.equal(result.state, 'undetermined')
    assert.equal(result.exitCode, 127)
  })

  test('the task may name its own undetermined codes', async () => {
    assert.equal((await run('exit 2', { task: { undeterminedCodes: [2] } })).result.state, 'undetermined')
    assert.equal((await run('exit 127', { task: { undeterminedCodes: [2] } })).result.state, 'fail')
  })

  test('a shell killed by a signal is undetermined', async () => {
    const { result } = await run('kill -KILL $$')
    assert.equal(result.state, 'undetermined')
    assert.equal(result.signal, 'SIGKILL')
    assert.equal(result.exitCode, null)
  })

  test('runs in the task directory with the task environment, without secret-looking variables', async () => {
    const { result, fx } = await run('pwd -P; echo "ci=$CI key=[$MY_API_KEY] dsh=[$DSH_HOME] plain=$PLAIN explicit=$NPM_TOKEN"', {
      task: { env: { CI: 'yes', NPM_TOKEN: 'from-task' } },
      baseEnv: { PATH: process.env.PATH, MY_API_KEY: 'secret', DSH_HOME: '/dsh', PLAIN: 'kept' },
    })
    assert.equal(result.state, 'pass')
    const [where, line] = result.tail.split('\n')
    assert.equal(where, fx.cwd)
    assert.equal(line, 'ci=yes key=[] dsh=[] plain=kept explicit=from-task')
  })

  test('inherits the process environment by default', async () => {
    process.env.RATCHET_GATE_TEST_PLAIN = 'inherited'
    try {
      const { result } = await run('echo "v=$RATCHET_GATE_TEST_PLAIN"')
      assert.equal(result.tail, 'v=inherited')
    } finally {
      delete process.env.RATCHET_GATE_TEST_PLAIN
    }
  })

  test('uses the shell words of the task', async () => {
    const dir = sandbox()
    const shell = join(dir, 'myshell')
    writeFileSync(shell, '#!/bin/sh\necho "shell got: $1 | $2 | $3"\nexit 4\n')
    chmodSync(shell, 0o755)
    const { result } = await run('the command', { task: { shell: [shell, '--flag', '-c'] } })
    assert.equal(result.tail, 'shell got: --flag | -c | the command')
    assert.equal(result.state, 'fail')
    assert.equal(result.exitCode, 4)
  })

  test('runs the check as the leader of its own process group', async () => {
    const { result } = await run('ps -o pgid= -p $$ | tr -d " "; echo $$')
    const [pgid, pid] = result.tail.split('\n').map(Number)
    assert.ok(pid > 1)
    assert.equal(pgid, pid, 'the shell is not the leader of a process group of its own')
    assert.notEqual(pgid, process.pid)
  })

  test('a timeout is undetermined and kills the whole process group', async () => {
    const dir = sandbox()
    const pidFile = join(dir, 'pid')
    const started = Date.now()
    const { result } = await run(`sleep 30 & echo $! > "${pidFile}"; echo started; wait`, { timeoutSec: 0.4, killGraceMs: 200 })
    assert.equal(result.state, 'undetermined')
    assert.equal(result.timedOut, true)
    assert.equal(result.aborted, false)
    assert.match(result.tail, /started/)
    assert.ok(Date.now() - started < 10_000)
    const background = Number(readFileSync(pidFile, 'utf8'))
    assert.ok(background > 1)
    assert.equal(await waitFor(() => !alive(background)), true, 'the background process survived the timeout')
  })

  test('a check that ignores SIGTERM is killed after the grace', async () => {
    const started = Date.now()
    const { result } = await run('trap "" TERM; echo armed; sleep 30', { timeoutSec: 0.3, killGraceMs: 150 })
    assert.equal(result.state, 'undetermined')
    assert.equal(result.timedOut, true)
    assert.equal(result.signal, 'SIGKILL')
    assert.ok(Date.now() - started < 10_000)
  })

  test('a timeout is undetermined even when the shell then exits 0', async () => {
    const { result } = await run('trap "exit 0" TERM; sleep 30 & wait', { timeoutSec: 0.3, killGraceMs: 2000 })
    assert.equal(result.timedOut, true)
    assert.equal(result.state, 'undetermined')
  })

  test('an abort is undetermined, kills the group, and tracks the running check while it runs', async () => {
    const dir = sandbox()
    const pidFile = join(dir, 'pid')
    const controller = new AbortController()
    const live = new Set()
    const pending = run(`sleep 30 & echo $! > "${pidFile}"; wait`, { signal: controller.signal, killGraceMs: 200, live })
    assert.equal(await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== ''), true)
    assert.equal(live.size, 1)
    controller.abort()
    const { result } = await pending
    assert.equal(result.state, 'undetermined')
    assert.equal(result.aborted, true)
    assert.equal(result.timedOut, false)
    assert.equal(live.size, 0)
    const background = Number(readFileSync(pidFile, 'utf8'))
    assert.equal(await waitFor(() => !alive(background)), true, 'the background process survived the abort')
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  })

  test('a signal that is already aborted starts nothing', async () => {
    const controller = new AbortController()
    controller.abort()
    const { result } = await run('echo should-not-run', {
      signal: controller.signal,
      spawn: () => { throw new Error('spawn must not be called') },
    })
    assert.equal(result.state, 'undetermined')
    assert.equal(result.aborted, true)
    assert.equal(result.error, null)
    assert.equal(result.tail, '')
  })

  test('removes its abort listener after a normal run', async () => {
    const controller = new AbortController()
    const { result } = await run('true', { signal: controller.signal })
    assert.equal(result.state, 'pass')
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    controller.abort()
  })

  test('a shell that cannot be started is undetermined', async () => {
    const { result } = await run('true', { task: { shell: ['/ratchet-gate-no-such-shell', '-c'] } })
    assert.equal(result.state, 'undetermined')
    assert.match(result.error, /ENOENT/)
    assert.equal(result.exitCode, null)
  })

  test('a spawn call that throws is undetermined', async () => {
    const { result } = await run('true', { spawn: () => { throw new Error('EAGAIN: no more processes') } })
    assert.equal(result.state, 'undetermined')
    assert.match(result.error, /EAGAIN/)
  })

  test('a missing working directory is undetermined', async () => {
    const fx = fixture()
    const { task } = lib.normalizeTask({ ...fx.data, cwd: join(fx.dir, 'gone') }, fx.taskFile)
    const result = await lib.runCheck(task, task.checks[0])
    assert.equal(result.state, 'undetermined')
    assert.notEqual(result.error, null)
  })

  test('decides on the exit status and kills what the shell left behind', async () => {
    const dir = sandbox()
    const pidFile = join(dir, 'pid')
    const started = Date.now()
    const { result } = await run(`sleep 30 & echo $! > "${pidFile}"; echo finished; exit 0`)
    assert.equal(result.state, 'pass')
    assert.match(result.tail, /finished/)
    assert.ok(Date.now() - started < 10_000, 'the result waited for the background process')
    const background = Number(readFileSync(pidFile, 'utf8'))
    assert.equal(await waitFor(() => !alive(background)), true, 'the leftover process survived')
  })

  test('keeps only a bounded tail of long output', async () => {
    const { result } = await run('i=0; while [ $i -lt 4000 ]; do echo "line $i padding padding padding padding"; i=$((i+1)); done; echo THE-END; exit 1', {
      task: { outputTailChars: 120 },
    })
    assert.equal(result.state, 'fail')
    assert.ok(result.tail.length <= 120)
    assert.ok(result.tail.endsWith('THE-END'))
    assert.match(result.tail, /line 3999/)
    assert.doesNotMatch(result.tail, /line 100 /)
  })

  test('keeps no output when outputTailChars is 0', async () => {
    const { result } = await run('echo hello; exit 1', { task: { outputTailChars: 0 } })
    assert.equal(result.state, 'fail')
    assert.equal(result.tail, '')
  })

  test('strips terminal colours from the tail', async () => {
    const { result } = await run('printf "\\033[31mred\\033[0m plain\\n"')
    assert.equal(result.tail, 'red plain')
  })

  test('does not wait for a process that escaped the group and holds the output open', async () => {
    // A detached grandchild is outside the process group, survives the sweep and keeps the pipes open.
    const escape = `"${process.execPath}" -e "require('child_process').spawn('sleep',['4'],{detached:true,stdio:'inherit'}).unref()"`
    const started = Date.now()
    const { result } = await run(`${escape}; echo shell-finished; exit 3`)
    assert.equal(result.state, 'fail')
    assert.equal(result.exitCode, 3)
    assert.match(result.tail, /shell-finished/)
    assert.ok(Date.now() - started < 3000, `the result waited for the escaped process (${Date.now() - started} ms)`)
  })

  test('an abort that arrives after the shell has exited does not change the result', async () => {
    const escape = `"${process.execPath}" -e "require('child_process').spawn('sleep',['4'],{detached:true,stdio:'inherit'}).unref()"`
    const controller = new AbortController()
    const { result } = await run(`${escape}; exit 1`, {
      signal: controller.signal,
      // The output stays open after the exit, so this abort lands between the exit and the result.
      spawn: (...args) => {
        const child = spawn(...args)
        child.on('exit', () => setImmediate(() => controller.abort()))
        return child
      },
    })
    assert.equal(controller.signal.aborted, true)
    assert.equal(result.state, 'fail')
    assert.equal(result.aborted, false)
    assert.equal(result.exitCode, 1)
  })

  test('a child that reports an error while running is undetermined and is killed', async () => {
    const dir = sandbox()
    const pidFile = join(dir, 'pid')
    const { result } = await run(`echo $$ > "${pidFile}"; sleep 30`, {
      spawn: (...args) => {
        const child = spawn(...args)
        const timer = setInterval(() => {
          if (!existsSync(pidFile) || readFileSync(pidFile, 'utf8').trim() === '') return
          clearInterval(timer)
          child.emit('error', new Error('synthetic child error'))
        }, 10)
        return child
      },
    })
    assert.equal(result.state, 'undetermined')
    assert.equal(result.error, 'synthetic child error')
    assert.equal(result.exitCode, null)
    const shell = Number(readFileSync(pidFile, 'utf8'))
    assert.equal(await waitFor(() => !alive(shell)), true, 'the shell survived')
  })

  test('gives up when no exit status arrives after the kill, and tolerates a broken output stream', async () => {
    // A stand-in child that never exits and has no process id, so nothing real is signalled.
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.stdout.destroy = () => {}
    child.stderr.destroy = () => {}
    const started = Date.now()
    const pending = run('irrelevant', { timeoutSec: 0.05, killGraceMs: 20, spawn: () => child })
    child.stdout.emit('data', Buffer.from('partial output\n'))
    child.stdout.emit('error', new Error('EPIPE'))
    const { result } = await pending
    assert.equal(result.state, 'undetermined')
    assert.equal(result.timedOut, true)
    assert.equal(result.exitCode, null)
    assert.equal(result.tail, 'partial output')
    assert.ok(Date.now() - started >= 2000, 'gave up before the hard stop')
    // A late exit after the result is settled changes nothing and must not throw.
    child.emit('exit', 0, null)
    child.emit('close')
  })

  test('an error reported after the exit status does not change the result', async () => {
    let reported = false
    const { result } = await run('exit 1', {
      spawn: (...args) => {
        const child = spawn(...args)
        // Registered after the runner's own listeners, so it fires once the exit status is recorded.
        queueMicrotask(() => child.on('exit', () => {
          reported = true
          child.emit('error', new Error('late error'))
        }))
        return child
      },
    })
    assert.equal(reported, true)
    assert.equal(result.state, 'fail')
    assert.equal(result.exitCode, 1)
    assert.equal(result.error, null)
  })

  test('a second reason to stop does not restart the grace', async () => {
    const controller = new AbortController()
    const started = Date.now()
    // The shell ignores SIGTERM: the timeout fires first, the abort arrives during the grace.
    // Timeout at 0.2 s, SIGKILL due at 1.2 s; a grace restarted by the abort would end at 1.7 s.
    setTimeout(() => controller.abort(), 700)
    const { result } = await run('trap "" TERM; sleep 30', { timeoutSec: 0.2, killGraceMs: 1000, signal: controller.signal })
    const elapsed = Date.now() - started
    assert.equal(result.state, 'undetermined')
    assert.equal(result.timedOut, true)
    assert.equal(result.aborted, true)
    assert.equal(result.signal, 'SIGKILL')
    assert.ok(elapsed >= 1150, `killed before the grace ended (${elapsed} ms)`)
    assert.ok(elapsed < 1650, `the abort restarted the grace (${elapsed} ms)`)
  })

  test('works for a plain object that names only a directory', async () => {
    const dir = sandbox()
    const result = await lib.runCheck({ cwd: dir }, { id: 'check', cmd: 'echo bare; exit 2', timeoutSec: 20 })
    assert.equal(result.state, 'fail')
    assert.equal(result.tail, 'bare')
  })

  test('a check without a usable timeout gets the default instead of timing out at once', async () => {
    const dir = sandbox()
    for (const timeoutSec of [undefined, 0, -1, Number.NaN, '5']) {
      const result = await lib.runCheck({ cwd: dir }, { id: 'check', cmd: 'sleep 0.1; echo slept', timeoutSec })
      assert.equal(result.state, 'pass', String(timeoutSec))
      assert.equal(result.timedOut, false)
    }
  })
})

describe('describeResult', () => {
  test('words each ending', () => {
    assert.equal(lib.describeResult({ exitCode: 1, ms: 2340 }), 'exit code 1 after 2.3 s')
    assert.equal(lib.describeResult({ exitCode: 0, ms: 40 }), 'exit code 0 after 0 s')
    assert.equal(lib.describeResult({ timedOut: true, signal: 'SIGTERM', ms: 300_000 }), 'timed out after 300 s')
    assert.equal(lib.describeResult({ signal: 'SIGKILL', ms: 1000 }), 'killed by SIGKILL after 1 s')
    assert.equal(lib.describeResult({ aborted: true, ms: 10 }), 'cancelled')
    assert.equal(lib.describeResult({ error: 'spawn ENOENT', ms: 1 }), 'could not run: spawn ENOENT')
    assert.equal(lib.describeResult({ exitCode: 1 }), 'exit code 1 after an unknown time')
    assert.equal(lib.describeResult({}), 'no exit status')
    assert.equal(lib.describeResult(undefined), 'no exit status')
  })
})

// ---- stop gate -------------------------------------------------------------------------------

describe('onStop', () => {
  const twoChecks = [{ id: 'check', cmd: 'npm test', timeoutSec: 5 }, { id: 'lint', cmd: 'npm run lint', timeoutSec: 5 }]
  /** A runCheck stub that answers from a map of check id -> result and records the calls. */
  function stub(results) {
    const calls = []
    const runCheck = async (check) => {
      calls.push(check.id)
      const result = results[check.id]
      if (result instanceof Error) throw result
      return result
    }
    return { runCheck, calls }
  }

  test('ends with pass when every check passes, running them in order', async () => {
    const { task } = fixture({ checks: twoChecks })
    const { runCheck, calls } = stub({ check: { state: 'pass' }, lint: { state: 'pass' } })
    assert.deepEqual(await lib.onStop(task, { continuations: 0 }, runCheck), { action: 'end', reason: 'pass' })
    assert.deepEqual(calls, ['check', 'lint'])
  })

  test('passes the check object of the task to runCheck', async () => {
    const { task } = fixture({ checks: twoChecks })
    const seen = []
    await lib.onStop(task, { continuations: 0 }, async (check) => { seen.push(check); return { state: 'pass' } })
    assert.deepEqual(seen, twoChecks)
  })

  test('continues with a message holding the failing command and the tail of its output', async () => {
    const { task } = fixture({ checks: twoChecks })
    const { runCheck, calls } = stub({ check: { state: 'fail', exitCode: 1, ms: 1200, tail: 'not ok 3 - clamps the upper bound\n# fail 1' } })
    const outcome = await lib.onStop(task, { continuations: 0 }, runCheck)
    assert.deepEqual(Object.keys(outcome).sort(), ['action', 'message'])
    assert.equal(outcome.action, 'continue')
    assert.equal(typeof outcome.message, 'string')
    assert.match(outcome.message, /Command: npm test/)
    assert.match(outcome.message, /not ok 3 - clamps the upper bound\n# fail 1/)
    assert.match(outcome.message, /exit code 1 after 1\.2 s/)
    assert.match(outcome.message, /continuation 1 of 3/)
    assert.match(outcome.message, /ratchet_report/)
    assert.deepEqual(calls, ['check'], 'a later check ran after the first failure')
  })

  test('names the second check when the first passes and the second fails', async () => {
    const { task } = fixture({ checks: twoChecks })
    const { runCheck, calls } = stub({ check: { state: 'pass' }, lint: { state: 'fail', exitCode: 2, tail: 'no-unused-vars' } })
    const outcome = await lib.onStop(task, { continuations: 2 }, runCheck)
    assert.equal(outcome.action, 'continue')
    assert.match(outcome.message, /Command: npm run lint/)
    assert.match(outcome.message, /no-unused-vars/)
    assert.match(outcome.message, /continuation 3 of 3/)
    assert.deepEqual(calls, ['check', 'lint'])
  })

  test('ends with cap once the continuations are used up', async () => {
    const { task } = fixture({ checks: twoChecks, maxContinuations: 2 })
    const failing = () => stub({ check: { state: 'fail', exitCode: 1, tail: 'x' } }).runCheck
    assert.equal((await lib.onStop(task, { continuations: 1 }, failing())).action, 'continue')
    assert.deepEqual(await lib.onStop(task, { continuations: 2 }, failing()), { action: 'end', reason: 'cap' })
    assert.deepEqual(await lib.onStop(task, { continuations: 7 }, failing()), { action: 'end', reason: 'cap' })
  })

  test('at the cap no check runs, because no result could change what happens', async () => {
    const { task } = fixture({ checks: twoChecks, maxContinuations: 1 })
    for (const answer of [{ state: 'fail', exitCode: 1 }, { state: 'pass' }, { state: 'undetermined' }]) {
      const { runCheck, calls } = stub({ check: answer, lint: answer })
      assert.deepEqual(await lib.onStop(task, { continuations: 1 }, runCheck), { action: 'end', reason: 'cap' })
      assert.deepEqual(calls, [])
    }
  })

  test('a cap of 0 switches the stop gate off', async () => {
    const { task } = fixture({ maxContinuations: 0 })
    const { runCheck, calls } = stub({ check: { state: 'fail', exitCode: 1 } })
    assert.deepEqual(await lib.onStop(task, { continuations: 0 }, runCheck), { action: 'end', reason: 'cap' })
    assert.deepEqual(calls, [])
  })

  test('a blocked report is named before the cap', async () => {
    const { task } = fixture({ maxContinuations: 0 })
    lib.writeReport(task, { status: 'blocked', summary: 's', blocker: 'b' })
    assert.deepEqual(await lib.onStop(task, { continuations: 0 }, async () => ({ state: 'fail' })), { action: 'end', reason: 'blocked' })
  })

  test('an undetermined check ends the turn and never steers', async () => {
    const { task } = fixture({ checks: twoChecks })
    const { runCheck, calls } = stub({ check: { state: 'undetermined', timedOut: true }, lint: { state: 'fail' } })
    assert.deepEqual(await lib.onStop(task, { continuations: 0 }, runCheck), { action: 'end', reason: 'undetermined' })
    assert.deepEqual(calls, ['check'])
    const second = stub({ check: { state: 'pass' }, lint: { state: 'undetermined' } })
    assert.deepEqual(await lib.onStop(task, { continuations: 0 }, second.runCheck), { action: 'end', reason: 'undetermined' })
  })

  test('a runCheck that throws, or answers with anything but pass or fail, is undetermined', async () => {
    const { task } = fixture()
    for (const result of [new Error('boom'), undefined, null, {}, { state: 'ok' }, { state: 'PASS' }, 'pass']) {
      const { runCheck } = stub({ check: result })
      assert.deepEqual(await lib.onStop(task, { continuations: 0 }, runCheck), { action: 'end', reason: 'undetermined' })
    }
    assert.deepEqual(await lib.onStop(task, { continuations: 0 }, () => { throw new Error('sync boom') }), { action: 'end', reason: 'undetermined' })
  })

  test('a valid blocked report ends the turn without running any check', async () => {
    const { task } = fixture()
    assert.deepEqual(lib.writeReport(task, { status: 'blocked', summary: 's', blocker: 'no database' }), { ok: true })
    const { runCheck, calls } = stub({ check: { state: 'fail' } })
    assert.deepEqual(await lib.onStop(task, { continuations: 0 }, runCheck), { action: 'end', reason: 'blocked' })
    assert.deepEqual(calls, [])
  })

  test('a blocked report written straight to the file counts too', async () => {
    const { task, reportFile } = fixture()
    writeFileSync(reportFile, JSON.stringify({ status: 'blocked', blocker: 'needs a decision' }))
    assert.deepEqual(await lib.onStop(task, { continuations: 0 }, async () => ({ state: 'fail' })), { action: 'end', reason: 'blocked' })
  })

  test('a done report, an invalid blocked report or an unreadable report does not end the turn', async () => {
    const { task, reportFile } = fixture()
    const failing = async () => ({ state: 'fail', exitCode: 1 })
    lib.writeReport(task, { status: 'done', summary: 'all good' })
    assert.equal((await lib.onStop(task, { continuations: 0 }, failing)).action, 'continue')
    writeFileSync(reportFile, JSON.stringify({ status: 'blocked', blocker: '' }))
    assert.equal((await lib.onStop(task, { continuations: 0 }, failing)).action, 'continue')
    writeFileSync(reportFile, 'not json')
    assert.equal((await lib.onStop(task, { continuations: 0 }, failing)).action, 'continue')
  })

  test('a task without checks ends with pass', async () => {
    const { task } = fixture({ checks: [] })
    assert.deepEqual(await lib.onStop(task, { continuations: 0 }, () => { throw new Error('nothing to run') }), { action: 'end', reason: 'pass' })
  })

  test('does not change the state and treats a missing count as zero', async () => {
    const { task } = fixture()
    const failing = async () => ({ state: 'fail', exitCode: 1 })
    const state = Object.freeze({ continuations: 1 })
    assert.match((await lib.onStop(task, state, failing)).message, /continuation 2 of 3/)
    assert.equal(state.continuations, 1)
    for (const odd of [undefined, null, {}, { continuations: -4 }, { continuations: 'x' }]) {
      assert.match((await lib.onStop(task, odd, failing)).message, /continuation 1 of 3/)
    }
  })

  test('the message says so when the command printed nothing, and omits output when the tail limit is 0', async () => {
    const silent = fixture()
    const quiet = await lib.onStop(silent.task, { continuations: 0 }, async () => ({ state: 'fail', exitCode: 1, tail: '' }))
    assert.match(quiet.message, /The command printed no output\./)
    const noTail = fixture({ outputTailChars: 0 })
    const bare = await lib.onStop(noTail.task, { continuations: 0 }, async () => ({ state: 'fail', exitCode: 1, tail: 'secret output' }))
    assert.doesNotMatch(bare.message, /secret output|printed no output|Last output/)
  })

  test('the message carries only the tail of long output and a clipped command', async () => {
    const long = 'c'.repeat(5000)
    const { task } = fixture({ outputTailChars: 50, checks: [{ id: 'check', cmd: long, timeoutSec: 5 }] })
    const outcome = await lib.onStop(task, { continuations: 0 }, async () => ({ state: 'fail', exitCode: 1, tail: `${'x'.repeat(500)}LAST-LINE` }))
    assert.match(outcome.message, /LAST-LINE/)
    assert.doesNotMatch(outcome.message, /x{60}/)
    assert.doesNotMatch(outcome.message, /c{2001}/)
    assert.match(outcome.message, /c{1999}…/)
  })

  test('uses the default cap and tail size for an object that names neither', async () => {
    const task = { cwd: sandbox(), checks: [{ id: 'check', cmd: 'npm test', timeoutSec: 1 }] }
    const failing = async () => ({ state: 'fail', exitCode: 1, tail: 'boom' })
    const outcome = await lib.onStop(task, { continuations: 2 }, failing)
    assert.match(outcome.message, /continuation 3 of 3/)
    assert.match(outcome.message, /Last output:\nboom/)
    assert.deepEqual(await lib.onStop(task, { continuations: 3 }, failing), { action: 'end', reason: 'cap' })
    assert.deepEqual(await lib.onStop({ cwd: task.cwd }, { continuations: 0 }, failing), { action: 'end', reason: 'pass' })
  })

  test('failureMessage tolerates a check without a command', () => {
    assert.match(lib.failureMessage({}, {}, { exitCode: 1, ms: 10 }, 0), /^The task is not done.*\n\nCommand: \nResult: exit code 1 after 0 s\n/)
    assert.match(lib.failureMessage({}, undefined, undefined, 1), /continuation 2 of 3\)\.\n\nCommand: \nResult: no exit status\n/)
  })

  test('works for a plain object of the task-file shape, with the real check runner', async () => {
    const fx = fixture()
    const task = { ...fx.data, checks: [{ id: 'check', cmd: 'echo "expected 3 got 4"; exit 1', timeoutSec: 20 }] }
    const outcome = await lib.onStop(task, { continuations: 0 }, check => lib.runCheck(task, check))
    assert.equal(outcome.action, 'continue')
    assert.match(outcome.message, /Command: echo "expected 3 got 4"; exit 1/)
    assert.match(outcome.message, /Last output:\nexpected 3 got 4/)
    const passing = { ...fx.data, checks: [{ id: 'check', cmd: 'true', timeoutSec: 20 }] }
    assert.deepEqual(await lib.onStop(passing, { continuations: 0 }, check => lib.runCheck(passing, check)), { action: 'end', reason: 'pass' })
  })
})

// ---- host-facing helpers ---------------------------------------------------------------------

describe('host-facing helpers', () => {
  test('makeSteerMessage builds the user-message shape of the agent loop', () => {
    const message = lib.makeSteerMessage('The check fails.', 'Task check failed; continuation 1 of 3')
    assert.deepEqual(Object.keys(message).sort(), ['content', 'id', 'role', 'source'])
    assert.equal(message.role, 'user')
    assert.deepEqual(message.content, [{ type: 'text', text: 'The check fails.' }])
    assert.deepEqual(message.source, { kind: 'ratchet-gate', form: 'notice', summary: 'Task check failed; continuation 1 of 3' })
    assert.match(message.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.ok(Object.isFrozen(message) && Object.isFrozen(message.content) && Object.isFrozen(message.content[0]) && Object.isFrozen(message.source))
    assert.deepEqual(JSON.parse(JSON.stringify(message)), message)
  })

  test('every message gets a fresh id and a summary of at most 120 characters', () => {
    const a = lib.makeSteerMessage('t', 's')
    const b = lib.makeSteerMessage('t', 's')
    assert.notEqual(a.id, b.id)
    const long = lib.makeSteerMessage('t', 'y'.repeat(500))
    assert.equal(long.source.summary.length, 120)
    assert.equal(lib.steerSummary(2, 3), 'Task check failed; continuation 2 of 3')
  })

  test('isSubAgent reads the session header', () => {
    assert.equal(lib.isSubAgent({ session: { header: { cwd: '/w' } } }), false)
    assert.equal(lib.isSubAgent({ session: { header: { origin: 'subagent', parentSession: 's1', delegationDepth: 1 } } }), true)
    assert.equal(lib.isSubAgent({ session: { header: { origin: 'subagent' } } }), true)
    assert.equal(lib.isSubAgent({ session: { header: { delegationDepth: 2 } } }), true)
    assert.equal(lib.isSubAgent({ session: { header: { delegationDepth: 0, parentSession: 'forked-from' } } }), false)
    assert.equal(lib.isSubAgent({ session: {} }), false)
    assert.equal(lib.isSubAgent({}), false)
    assert.equal(lib.isSubAgent(undefined), false)
  })

  test('hasPendingInput reads the next-step inbox', () => {
    assert.equal(lib.hasPendingInput({ inbox: { nextStep: [] } }), false)
    assert.equal(lib.hasPendingInput({ inbox: { nextStep: [{}] } }), true)
    assert.equal(lib.hasPendingInput({ inbox: {} }), false)
    assert.equal(lib.hasPendingInput({}), false)
    assert.equal(lib.hasPendingInput(undefined), false)
  })

  test('serviceValue describes the active or inert state', () => {
    const { task } = fixture()
    assert.deepEqual(lib.serviceValue(task), { name: 'ratchet-gate', active: true, taskId: 'T0001', attempt: 1 })
    assert.deepEqual(lib.serviceValue(null, 'RATCHET_TASK_FILE is not set'), { name: 'ratchet-gate', active: false, reason: 'RATCHET_TASK_FILE is not set' })
    assert.deepEqual(lib.serviceValue(null), { name: 'ratchet-gate', active: false, reason: '' })
    assert.ok(Object.isFrozen(lib.serviceValue(task)))
  })

  test('readConfig applies defaults and rejects bad values', () => {
    assert.deepEqual(lib.readConfig(undefined), { enabled: true, killGraceMs: 2000 })
    assert.deepEqual(lib.readConfig({}), { enabled: true, killGraceMs: 2000 })
    assert.deepEqual(lib.readConfig('nonsense'), { enabled: true, killGraceMs: 2000 })
    assert.deepEqual(lib.readConfig({ enabled: false, killGraceMs: 0, other: 1 }), { enabled: false, killGraceMs: 0 })
    assert.throws(() => lib.readConfig({ enabled: 'yes' }), /ratchet-gate: "enabled" must be true or false \(got "yes"\)/)
    assert.throws(() => lib.readConfig({ killGraceMs: -1 }), /ratchet-gate: "killGraceMs" must be an integer from 0 to 60000/)
    assert.throws(() => lib.readConfig({ killGraceMs: 1.5 }), /"killGraceMs"/)
    assert.throws(() => lib.readConfig({ killGraceMs: 60_001 }), /"killGraceMs"/)
    assert.throws(() => lib.readConfig({ killGraceMs: '2000' }), /"killGraceMs"/)
  })

  test('the names other parts rely on', () => {
    assert.equal(lib.SERVICE_NAME, 'ratchetGate')
    assert.equal(lib.PLUGIN_NAME, 'ratchet-gate')
    assert.equal(lib.TASK_FILE_ENV, 'RATCHET_TASK_FILE')
    assert.deepEqual({ ...lib.DENIAL_INFO }, { name: 'RatchetGateDenial', code: 'RATCHET_GATE_DENIED' })
  })
})

// ---- hook wiring through a fake plugin context -----------------------------------------------

/**
 * A stand-in for the plugin context: it records registrations and offers the two services the
 * guard uses. `fs.resolve` names targets as the Harness file provider does (absolute spelling,
 * then the physical path), relative to the session directory `workingDirectory.ensure` returns.
 */
function fakeContext({ sessionCwd, failRegister = false, failResolve = false } = {}) {
  const order = []
  const listeners = {}
  const tools = []
  const effects = []
  const provided = {}
  const calls = { ensure: [], resolve: [] }
  const ctx = {
    on(event, listener, options) {
      order.push(`on:${event}`)
      ;(listeners[event] ??= []).push({ listener, options })
      return () => {}
    },
    effect(execute, label) {
      order.push('effect')
      const dispose = execute()
      effects.push({ label, dispose })
      return dispose
    },
    provide(serviceName, value) {
      order.push(`provide:${serviceName}`)
      provided[serviceName] = value
      return () => {}
    },
    tools: {
      register(definition, options) {
        order.push(`tool:${definition.name}`)
        if (failRegister) throw new Error('tool registration refused')
        tools.push({ definition, options })
        return () => {}
      },
    },
    workingDirectory: {
      async ensure(agent, signal) {
        calls.ensure.push({ agent, signal })
        return sessionCwd
      },
    },
    fs: {
      async resolve(path, options) {
        calls.resolve.push({ path, options })
        if (failResolve) throw new Error('FS_NOT_FOUND')
        const displayPath = path.startsWith('/') ? path : join(options?.cwd ?? '/', path)
        return { displayPath, targetKey: lib.canonicalPath(displayPath) }
      },
      processPath: target => String(target.targetKey),
    },
  }
  return { ctx, order, listeners, tools, effects, provided, calls }
}

function fakeAgent({ sub = false, pending = 0 } = {}) {
  const steered = []
  const agent = {
    steered,
    inbox: { nextStep: Array.from({ length: pending }, () => ({})) },
    session: { header: sub ? { origin: 'subagent', delegationDepth: 1 } : {} },
    steer(message) {
      steered.push(message)
      agent.inbox.nextStep.push(message) // as the real inbox: steered input is pending until the next step claims it
    },
    /** What the loop does when the next step starts. */
    claim() { agent.inbox.nextStep.length = 0 },
  }
  return agent
}

/**
 * Mount the plugin against a fake context with RATCHET_TASK_FILE set as given and RATCHET_ROLE set to
 * `role` (default `worker`, as in a worker run; `null` leaves it unset).
 */
function mount(t, taskFile, { config, construct = false, role = 'worker', ...contextOptions } = {}) {
  const logs = []
  t.mock.method(console, 'warn', (...parts) => { logs.push(parts.map(String).join(' ')) })
  const saved = { file: process.env.RATCHET_TASK_FILE, role: process.env.RATCHET_ROLE }
  const fake = fakeContext(contextOptions)
  try {
    restoreEnv('RATCHET_TASK_FILE', taskFile)
    restoreEnv('RATCHET_ROLE', role ?? undefined)
    // Cordis calls a function declaration with `new`; both forms must behave the same.
    if (construct) new plugin.apply(fake.ctx, config) // eslint-disable-line no-new, new-cap
    else plugin.apply(fake.ctx, config)
  } finally {
    restoreEnv('RATCHET_TASK_FILE', saved.file)
    restoreEnv('RATCHET_ROLE', saved.role)
  }
  const stop = payload => fake.listeners['agent/turn-stopping'][0].listener(payload)
  const preExecute = (exec, next) => fake.listeners['tools/pre-execute'][0].listener(exec, next)
  return { ...fake, logs, stop, preExecute }
}

const liveSignal = () => new AbortController().signal

describe('plugin exports', () => {
  test('names the row and declares the services it uses', () => {
    assert.equal(plugin.name, 'ratchet-gate')
    assert.deepEqual(plugin.inject, ['tools', 'fs', 'workingDirectory'])
    assert.equal(typeof plugin.apply, 'function')
    assert.equal(plugin.default, undefined)
  })

  test('imports nothing from a Harness package', () => {
    for (const file of ['../index.js', '../lib.js']) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8')
      const specifiers = [...source.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm), ...source.matchAll(/\bimport\(\s*['"]([^'"]+)['"]/g)].map(m => m[1])
      assert.ok(specifiers.length > 0, file)
      for (const specifier of specifiers) {
        // inbox.mjs: the operator-guidance inbox format, shared with the supervisor (ratchet DESIGN.md 11.5);
        // trespass.mjs: the trespass matcher, shared with the supervisor's monitor (ratchet FLOW.md F23).
        assert.ok(specifier.startsWith('node:') || specifier.startsWith('./') || ['../ratchet/src/exec.mjs', '../ratchet/src/evidence.mjs', '../ratchet/src/inbox.mjs', '../ratchet/src/trespass.mjs'].includes(specifier), `${file} imports ${specifier}`)
      }
    }
  })
})

describe('inert plugin', () => {
  test('without RATCHET_TASK_FILE it provides its service and registers nothing else', (t) => {
    const m = mount(t, undefined)
    assert.deepEqual(m.order, ['provide:ratchetGate'])
    assert.deepEqual(m.provided.ratchetGate, { name: 'ratchet-gate', active: false, reason: 'RATCHET_TASK_FILE is not set' })
    assert.deepEqual(m.listeners, {})
    assert.deepEqual(m.tools, [])
    assert.deepEqual(m.effects, [])
    assert.deepEqual(m.logs, ['[ratchet-gate] inert: RATCHET_TASK_FILE is not set'])
  })

  test('with an unreadable task file it is inert and says why on stderr', (t) => {
    const m = mount(t, join(sandbox(), 'missing.json'))
    assert.deepEqual(m.order, ['provide:ratchetGate'])
    assert.equal(m.provided.ratchetGate.active, false)
    assert.match(m.logs[0], /^\[ratchet-gate\] inert: RATCHET_TASK_FILE is unusable \(cannot read the task file: ENOENT\)$/)
  })

  test('with an invalid task file it is inert', (t) => {
    const fx = fixture({ checks: 'npm test' })
    const m = mount(t, fx.taskFile)
    assert.deepEqual(m.order, ['provide:ratchetGate'])
    assert.match(m.provided.ratchetGate.reason, /"checks" must be a list/)
  })

  test('in a planner, verifier or auditor run it is inert even when RATCHET_TASK_FILE names a good task file', (t) => {
    const fx = fixture()
    for (const role of ['planner', 'verifier', 'auditor', null]) {
      const m = mount(t, fx.taskFile, { role })
      assert.deepEqual(m.order, ['provide:ratchetGate'], String(role))
      assert.deepEqual(m.listeners, {})
      assert.deepEqual(m.tools, [])
      assert.equal(m.provided.ratchetGate.active, false)
      assert.match(m.provided.ratchetGate.reason, /^RATCHET_ROLE is .*, not "worker": the plugin acts only in worker runs$/)
      assert.match(m.logs[0], /^\[ratchet-gate\] inert: RATCHET_ROLE is /)
    }
  })

  test('with enabled: false it is inert even when the task file is good', (t) => {
    const fx = fixture()
    const m = mount(t, fx.taskFile, { config: { enabled: false } })
    assert.deepEqual(m.order, ['provide:ratchetGate'])
    assert.deepEqual(m.provided.ratchetGate, { name: 'ratchet-gate', active: false, reason: 'disabled by its row config' })
  })

  test('is the same when constructed with new, as cordis does', (t) => {
    const m = mount(t, undefined, { construct: true })
    assert.deepEqual(m.order, ['provide:ratchetGate'])
  })

  test('a bad row config fails activation before anything is provided', (t) => {
    const fake = fakeContext()
    t.mock.method(console, 'warn', () => {})
    assert.throws(() => plugin.apply(fake.ctx, { killGraceMs: 'soon' }), /ratchet-gate: "killGraceMs"/)
    assert.deepEqual(fake.order, [])
  })
})

describe('active plugin', () => {
  test('registers the stop listener, the prepended guard listener, the report tool and its cleanup, then the service', (t) => {
    const fx = fixture()
    const before = process.listenerCount('exit')
    const m = mount(t, fx.taskFile)
    assert.deepEqual(m.order, ['effect', 'on:agent/turn-stopping', 'on:tools/pre-execute', 'tool:ratchet_report', 'tool:ratchet_run_check', 'provide:ratchetGate'])
    assert.deepEqual(m.listeners['tools/pre-execute'][0].options, { prepend: true })
    assert.equal(m.listeners['agent/turn-stopping'][0].options, undefined)
    assert.deepEqual(m.provided.ratchetGate, { name: 'ratchet-gate', active: true, taskId: 'T0001', attempt: 1 })
    assert.match(m.logs.at(-1), /^\[ratchet-gate\] active: task T0001 attempt 1; 1 check\(s\), up to 3 continuation\(s\), 3 guarded glob\(s\)$/)
    assert.equal(process.listenerCount('exit'), before + 1)
    m.effects[0].dispose()
    assert.equal(process.listenerCount('exit'), before)
  })

  test('registers the same things when constructed with new', (t) => {
    const fx = fixture()
    const m = mount(t, fx.taskFile, { construct: true })
    assert.deepEqual(m.order, ['effect', 'on:agent/turn-stopping', 'on:tools/pre-execute', 'tool:ratchet_report', 'tool:ratchet_run_check', 'provide:ratchetGate'])
    m.effects[0].dispose()
  })

  test('fails closed: when a registration throws, apply throws and the service is never provided', (t) => {
    const fx = fixture()
    const logs = []
    t.mock.method(console, 'warn', (...parts) => { logs.push(parts.join(' ')) })
    const fake = fakeContext({ failRegister: true })
    const saved = { file: process.env.RATCHET_TASK_FILE, role: process.env.RATCHET_ROLE }
    process.env.RATCHET_TASK_FILE = fx.taskFile
    process.env.RATCHET_ROLE = 'worker'
    try {
      assert.throws(() => plugin.apply(fake.ctx, {}), /tool registration refused/)
    } finally {
      restoreEnv('RATCHET_TASK_FILE', saved.file)
      restoreEnv('RATCHET_ROLE', saved.role)
    }
    assert.equal('ratchetGate' in fake.provided, false)
    assert.equal(fake.order.includes('provide:ratchetGate'), false)
    fake.effects[0].dispose()
  })
})

describe('stop gate wiring', () => {
  test('steers the root agent with a well-formed message while the check fails, up to the cap for the run', async (t) => {
    const fx = fixture({ checks: [{ id: 'check', cmd: 'echo "not ok 1 - adds"; exit 1', timeoutSec: 20 }], maxContinuations: 2 })
    const m = mount(t, fx.taskFile)
    const agent = fakeAgent()

    assert.equal(await m.stop({ agent, turn: 1, signal: liveSignal() }), undefined)
    assert.equal(agent.steered.length, 1)
    const message = agent.steered[0]
    assert.deepEqual(Object.keys(message).sort(), ['content', 'id', 'role', 'source'])
    assert.equal(message.role, 'user')
    assert.equal(message.content.length, 1)
    assert.equal(message.content[0].type, 'text')
    assert.match(message.content[0].text, /Command: echo "not ok 1 - adds"; exit 1/)
    assert.match(message.content[0].text, /Last output:\nnot ok 1 - adds/)
    assert.match(message.content[0].text, /continuation 1 of 2/)
    assert.deepEqual(message.source, { kind: 'ratchet-gate', form: 'notice', summary: 'Task check failed; continuation 1 of 2' })
    assert.ok(Object.isFrozen(message))

    agent.claim()
    // A new turn number does not reset the count: the cap is per run.
    assert.equal(await m.stop({ agent, turn: 2, signal: liveSignal() }), undefined)
    assert.equal(agent.steered.length, 2)
    assert.equal(agent.steered[1].source.summary, 'Task check failed; continuation 2 of 2')
    assert.notEqual(agent.steered[1].id, agent.steered[0].id)

    agent.claim()
    assert.equal(await m.stop({ agent, turn: 2, signal: liveSignal() }), undefined)
    assert.equal(agent.steered.length, 2, 'steered beyond the cap')
    assert.ok(m.logs.some(line => /stop gate: turn 2 ends \(cap\)/.test(line)))
    assert.equal(m.logs.filter(line => /check "check": fail \(exit code 1 after /.test(line)).length, 2, 'a check ran at the cap')
    m.effects[0].dispose()
  })

  test('does not steer when the checks pass', async (t) => {
    const fx = fixture({ checks: [{ id: 'check', cmd: 'true', timeoutSec: 20 }] })
    const m = mount(t, fx.taskFile)
    const agent = fakeAgent()
    assert.equal(await m.stop({ agent, turn: 1, signal: liveSignal() }), undefined)
    assert.deepEqual(agent.steered, [])
    assert.ok(m.logs.some(line => /stop gate: turn 1 ends \(pass\)/.test(line)))
    m.effects[0].dispose()
  })

  test('does not steer when a check cannot be decided', async (t) => {
    const fx = fixture({ checks: [{ id: 'check', cmd: 'exit 127', timeoutSec: 20 }] })
    const m = mount(t, fx.taskFile)
    const agent = fakeAgent()
    assert.equal(await m.stop({ agent, turn: 1, signal: liveSignal() }), undefined)
    assert.deepEqual(agent.steered, [])
    assert.ok(m.logs.some(line => /stop gate: turn 1 ends \(undetermined\)/.test(line)))
    m.effects[0].dispose()
  })

  test('ignores sub-agents, cancelled turns and turns that already have input pending, without running a check', async (t) => {
    const fx = fixture()
    const marker = join(fx.dir, 'ran')
    const withMarker = fixture({ checks: [{ id: 'check', cmd: `touch "${marker}"; exit 1`, timeoutSec: 20 }] })
    const m = mount(t, withMarker.taskFile)

    const child = fakeAgent({ sub: true })
    assert.equal(await m.stop({ agent: child, turn: 1, signal: liveSignal() }), undefined)
    assert.deepEqual(child.steered, [])

    const cancelled = new AbortController()
    cancelled.abort()
    const root = fakeAgent()
    assert.equal(await m.stop({ agent: root, turn: 1, signal: cancelled.signal }), undefined)
    assert.deepEqual(root.steered, [])

    const busy = fakeAgent({ pending: 1 })
    assert.equal(await m.stop({ agent: busy, turn: 1, signal: liveSignal() }), undefined)
    assert.deepEqual(busy.steered, [])

    assert.equal(existsSync(marker), false, 'a check ran for an ignored stop')
    // The same listener does act for the root agent.
    assert.equal(await m.stop({ agent: root, turn: 1, signal: liveSignal() }), undefined)
    assert.equal(existsSync(marker), true)
    assert.equal(root.steered.length, 1)
    m.effects[0].dispose()
  })

  test('kills the check and does not steer when the turn is cancelled meanwhile', async (t) => {
    const dir = sandbox()
    const pidFile = join(dir, 'pid')
    const fx = fixture({ checks: [{ id: 'check', cmd: `echo $$ > "${pidFile}"; sleep 30; exit 1`, timeoutSec: 60 }] })
    const m = mount(t, fx.taskFile, { config: { killGraceMs: 200 } })
    const agent = fakeAgent()
    const controller = new AbortController()
    const stopping = m.stop({ agent, turn: 1, signal: controller.signal })
    assert.equal(await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== ''), true)
    controller.abort()
    assert.equal(await stopping, undefined)
    assert.deepEqual(agent.steered, [])
    const shell = Number(readFileSync(pidFile, 'utf8'))
    assert.equal(await waitFor(() => !alive(shell)), true)
    assert.ok(m.logs.some(line => /stop gate: turn 1 ends \(undetermined\)/.test(line)))
    m.effects[0].dispose()
  })

  test('does not steer, and spends no continuation, when other input arrives during the check', async (t) => {
    const fx = fixture({ checks: [{ id: 'check', cmd: 'sleep 0.3; exit 1', timeoutSec: 20 }], maxContinuations: 1 })
    const m = mount(t, fx.taskFile)
    const agent = fakeAgent()
    const stopping = m.stop({ agent, turn: 1, signal: liveSignal() })
    agent.inbox.nextStep.push({ from: 'another plugin' })
    assert.equal(await stopping, undefined)
    assert.deepEqual(agent.steered, [])
    assert.ok(m.logs.some(line => /not steered/.test(line)))
    agent.claim()
    await m.stop({ agent, turn: 1, signal: liveSignal() })
    assert.equal(agent.steered.length, 1, 'the unused continuation was counted')
    m.effects[0].dispose()
  })

  test('does not steer when the signal aborts after the check finished', async (t) => {
    const fx = fixture({ checks: [{ id: 'check', cmd: 'exit 1', timeoutSec: 20 }] })
    const m = mount(t, fx.taskFile)
    const agent = fakeAgent()
    // A signal that reads as aborted from the moment the check has finished (when the runner
    // removes its abort listener), which is the window between the check and the steer.
    let finished = false
    const signal = {
      get aborted() { return finished },
      addEventListener() {},
      removeEventListener() { finished = true },
    }
    assert.equal(await m.stop({ agent, turn: 1, signal }), undefined)
    assert.deepEqual(agent.steered, [])
    m.effects[0].dispose()
  })

  test('never throws out of the listener, and counts no continuation, when steering fails', async (t) => {
    const fx = fixture({ checks: [{ id: 'check', cmd: 'exit 1', timeoutSec: 20 }], maxContinuations: 1 })
    const m = mount(t, fx.taskFile)
    const broken = fakeAgent()
    broken.steer = () => { throw new Error('message "x" is already pending') }
    assert.equal(await m.stop({ agent: broken, turn: 1, signal: liveSignal() }), undefined)
    assert.ok(m.logs.some(line => /stop gate skipped:.*already pending/.test(line)))
    const healthy = fakeAgent()
    await m.stop({ agent: healthy, turn: 1, signal: liveSignal() })
    assert.equal(healthy.steered.length, 1)
    m.effects[0].dispose()
  })

  test('never throws out of the listener for a malformed payload', async (t) => {
    const fx = fixture({ checks: [{ id: 'check', cmd: 'exit 1', timeoutSec: 20 }] })
    const m = mount(t, fx.taskFile)
    assert.equal(await m.stop({ agent: undefined, turn: 1, signal: undefined }), undefined)
    assert.equal(await m.stop({ agent: { get session() { throw new Error('exploding getter') } }, turn: 1 }), undefined)
    assert.ok(m.logs.some(line => /stop gate skipped:/.test(line)))
    m.effects[0].dispose()
  })

  test('ends the turn without a check once a blocked report was filed through the tool', async (t) => {
    const marker = join(sandbox(), 'ran')
    const fx = fixture({ checks: [{ id: 'check', cmd: `touch "${marker}"; exit 1`, timeoutSec: 20 }] })
    const m = mount(t, fx.taskFile)
    const confirmation = await m.tools[0].definition.execute({ status: 'blocked', summary: 'Cannot reach the database.', blocker: 'No DATABASE_URL.' })
    assert.match(confirmation, /^Blocked report filed\./)
    const agent = fakeAgent()
    assert.equal(await m.stop({ agent, turn: 1, signal: liveSignal() }), undefined)
    assert.deepEqual(agent.steered, [])
    assert.equal(existsSync(marker), false)
    assert.ok(m.logs.some(line => /stop gate: turn 1 ends \(blocked\)/.test(line)))
    m.effects[0].dispose()
  })

  test('unloading the plugin kills a running check', async (t) => {
    const dir = sandbox()
    const pidFile = join(dir, 'pid')
    const fx = fixture({ checks: [{ id: 'check', cmd: `echo $$ > "${pidFile}"; sleep 30; exit 1`, timeoutSec: 60 }] })
    const m = mount(t, fx.taskFile)
    const agent = fakeAgent()
    const stopping = m.stop({ agent, turn: 1, signal: liveSignal() })
    assert.equal(await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== ''), true)
    const shell = Number(readFileSync(pidFile, 'utf8'))
    m.effects[0].dispose()
    assert.equal(await stopping, undefined)
    assert.equal(await waitFor(() => !alive(shell)), true)
    assert.deepEqual(agent.steered, [], 'steered after a check that was killed')
  })
})

describe('write guard wiring', () => {
  const allow = { kind: 'allow' }
  function nextSpy(decision = allow) {
    const spy = async () => {
      spy.calls++
      return decision
    }
    spy.calls = 0
    return spy
  }

  test('denies a write to a protected path without calling next', async (t) => {
    const fx = fixture()
    const m = mount(t, fx.taskFile, { sessionCwd: fx.cwd })
    const next = nextSpy()
    const agent = fakeAgent()
    const signal = liveSignal()
    const decision = await m.preExecute({ name: 'write', arguments: { file_path: 'test/a.test.js', content: 'x' }, agent, signal }, next)
    assert.deepEqual(Object.keys(decision).sort(), ['info', 'kind', 'reason'])
    assert.equal(decision.kind, 'deny')
    assert.match(decision.reason, /"test\/a\.test\.js" is protected by the task contract/)
    assert.deepEqual(decision.info, { name: 'RatchetGateDenial', code: 'RATCHET_GATE_DENIED' })
    assert.equal(next.calls, 0)
    assert.deepEqual(m.calls.ensure, [{ agent, signal }])
    assert.deepEqual(m.calls.resolve, [{ path: 'test/a.test.js', options: { cwd: fx.cwd, signal } }])
    assert.ok(m.logs.some(line => /write guard: denied a write call/.test(line)))
    m.effects[0].dispose()
  })

  test('returns what next returns for an allowed write and for tools that write no file', async (t) => {
    const fx = fixture()
    const m = mount(t, fx.taskFile, { sessionCwd: fx.cwd })
    const downstream = { kind: 'ask', reason: 'from another listener' }
    const next = nextSpy(downstream)
    assert.equal(await m.preExecute({ name: 'write', arguments: { file_path: 'src/a.js', content: 'x' }, agent: fakeAgent(), signal: liveSignal() }, next), downstream)
    assert.equal(await m.preExecute({ name: 'bash', arguments: { command: 'rm -rf test', description: 'x' }, agent: fakeAgent(), signal: liveSignal() }, next), downstream)
    assert.equal(await m.preExecute({ name: 'read', arguments: { file_path: 'test/a.test.js' }, agent: fakeAgent(), signal: liveSignal() }, next), downstream)
    assert.equal(next.calls, 3)
    assert.equal(m.calls.resolve.length, 1, 'a path was resolved for a tool that writes no file')
    m.effects[0].dispose()
  })

  test('judges the path as resolved against the session directory, not as written', async (t) => {
    const fx = fixture()
    // The session has moved into test/: a bare file name now lands in the protected tree.
    const m = mount(t, fx.taskFile, { sessionCwd: join(fx.cwd, 'test') })
    const decision = await m.preExecute({ name: 'edit', arguments: { file_path: 'a.js', old_string: 'a', new_string: 'b' }, agent: fakeAgent(), signal: liveSignal() }, nextSpy())
    assert.equal(decision.kind, 'deny')
    assert.match(decision.reason, /"test\/a\.js"/)
    // And "../src/a.js" from there is not protected.
    const next = nextSpy()
    assert.equal(await m.preExecute({ name: 'edit', arguments: { file_path: '../src/a.js', old_string: 'a', new_string: 'b' }, agent: fakeAgent(), signal: liveSignal() }, next), allow)
    m.effects[0].dispose()
  })

  test('follows a symlink into a protected directory', async (t) => {
    const fx = fixture()
    symlinkSync(join(fx.cwd, 'test'), join(fx.cwd, 'src', 'shortcut'))
    const m = mount(t, fx.taskFile, { sessionCwd: fx.cwd })
    const decision = await m.preExecute({ name: 'write', arguments: { file_path: 'src/shortcut/new.test.js', content: 'x' }, agent: fakeAgent(), signal: liveSignal() }, nextSpy())
    assert.equal(decision.kind, 'deny')
    assert.match(decision.reason, /"test\/new\.test\.js"/)
    m.effects[0].dispose()
  })

  test('denies writes to the task file and the report file', async (t) => {
    const fx = fixture()
    const m = mount(t, fx.taskFile, { sessionCwd: fx.cwd })
    for (const file of [fx.taskFile, fx.reportFile]) {
      const decision = await m.preExecute({ name: 'write', arguments: { file_path: file, content: '{}' }, agent: fakeAgent(), signal: liveSignal() }, nextSpy())
      assert.equal(decision.kind, 'deny', file)
    }
    m.effects[0].dispose()
  })

  test('denies an apply_patch call that touches a protected path', async (t) => {
    const fx = fixture()
    const m = mount(t, fx.taskFile, { sessionCwd: fx.cwd })
    const input = '*** Begin Patch\n*** Add File: src/b.js\n+x\n*** Update File: src/a.js\n*** Move to: test/a.js\n@@\n-a\n+b\n*** End Patch'
    const next = nextSpy()
    const decision = await m.preExecute({ name: 'apply_patch', arguments: { input }, agent: fakeAgent(), signal: liveSignal() }, next)
    assert.equal(decision.kind, 'deny')
    assert.match(decision.reason, /"test\/a\.js"/)
    assert.equal(next.calls, 0)
    assert.equal(m.calls.ensure.length, 1, 'the session directory was looked up more than once for one call')
    m.effects[0].dispose()
  })

  test('applies to sub-agents too', async (t) => {
    const fx = fixture()
    const m = mount(t, fx.taskFile, { sessionCwd: fx.cwd })
    const decision = await m.preExecute({ name: 'write', arguments: { file_path: 'package.json', content: '{}' }, agent: fakeAgent({ sub: true }), signal: liveSignal() }, nextSpy())
    assert.equal(decision.kind, 'deny')
    m.effects[0].dispose()
  })

  test('for a call without an agent it resolves without a session directory', async (t) => {
    const fx = fixture()
    const m = mount(t, fx.taskFile, { sessionCwd: fx.cwd })
    const signal = liveSignal()
    const decision = await m.preExecute({ name: 'write', arguments: { file_path: join(fx.cwd, 'test', 'a.js'), content: 'x' }, signal }, nextSpy())
    assert.equal(decision.kind, 'deny')
    assert.deepEqual(m.calls.ensure, [])
    assert.deepEqual(m.calls.resolve[0].options, { signal })
    m.effects[0].dispose()
  })

  test('still denies a protected path, judged as written, when the provider cannot resolve it', async (t) => {
    const fx = fixture()
    const m = mount(t, fx.taskFile, { sessionCwd: fx.cwd, failResolve: true })
    const denied = await m.preExecute({ name: 'write', arguments: { file_path: 'test/a.js', content: 'x' }, agent: fakeAgent(), signal: liveSignal() }, nextSpy())
    assert.equal(denied.kind, 'deny')
    const next = nextSpy()
    assert.equal(await m.preExecute({ name: 'write', arguments: { file_path: 'src/a.js', content: 'x' }, agent: fakeAgent(), signal: liveSignal() }, next), allow)
    assert.equal(next.calls, 1)
    m.effects[0].dispose()
  })

  test('hands the call on when the guard itself fails, and logs it', async (t) => {
    const fx = fixture()
    const m = mount(t, fx.taskFile, { sessionCwd: fx.cwd })
    const next = nextSpy()
    const exploding = { name: 'write', get arguments() { throw new Error('exploding arguments') }, agent: fakeAgent(), signal: liveSignal() }
    assert.equal(await m.preExecute(exploding, next), allow)
    assert.equal(await m.preExecute(undefined, next), allow)
    assert.equal(next.calls, 2)
    assert.ok(m.logs.some(line => /write guard skipped:.*exploding arguments/.test(line)))
    m.effects[0].dispose()
  })

  test('passes through arguments of an unexpected shape', async (t) => {
    const fx = fixture()
    const m = mount(t, fx.taskFile, { sessionCwd: fx.cwd })
    const next = nextSpy()
    for (const args of ['{"file_path": "test/a.js"', null, 42, ['test/a.js'], {}, { file_path: 7 }]) {
      assert.equal(await m.preExecute({ name: 'write', arguments: args, agent: fakeAgent(), signal: liveSignal() }, next), allow)
    }
    assert.equal(next.calls, 6)
    m.effects[0].dispose()
  })

  test('does not swallow a failure of a later listener', async (t) => {
    const fx = fixture()
    const m = mount(t, fx.taskFile, { sessionCwd: fx.cwd })
    const failing = async () => { throw new Error('downstream failure') }
    await assert.rejects(m.preExecute({ name: 'write', arguments: { file_path: 'src/a.js', content: 'x' }, agent: fakeAgent(), signal: liveSignal() }, failing), /downstream failure/)
    m.effects[0].dispose()
  })
})

describe('report tool wiring', () => {
  test('declares a raw tool definition the Harness accepts', (t) => {
    const fx = fixture()
    const m = mount(t, fx.taskFile)
    const { definition, options } = m.tools[0]
    assert.equal(definition.name, 'ratchet_report')
    assert.equal(typeof definition.description, 'string')
    assert.ok(definition.description.length > 40)
    assert.deepEqual(definition.parameters, JSON.parse(JSON.stringify(lib.REPORT_PARAMETERS)))
    assert.equal(Object.isFrozen(definition.parameters), false)
    assert.deepEqual(definition.output.schema, { type: 'string' })
    assert.deepEqual(definition.output.render({}, 'Report filed.'), [{ type: 'text', text: 'Report filed.' }])
    assert.equal(typeof definition.execute, 'function')
    assert.equal(typeof options.when, 'function')
    m.effects[0].dispose()
  })

  test('writes the report file and returns a short confirmation', async (t) => {
    const fx = fixture()
    const m = mount(t, fx.taskFile)
    const text = await m.tools[0].definition.execute({ status: 'done', summary: 'Implemented clamp.', verification: ['node check.mjs -> ok'] })
    assert.equal(typeof text, 'string')
    assert.match(text, /^Report filed\./)
    assert.ok(text.length < 200)
    assert.deepEqual(JSON.parse(readFileSync(fx.reportFile, 'utf8')), {
      status: 'done', summary: 'Implemented clamp.', blocker: '', request: '', resumeCondition: '', verification: ['node check.mjs -> ok'],
    })
    assert.ok(m.logs.some(line => /report filed/.test(line)))
    m.effects[0].dispose()
  })

  test('reports invalid arguments as a tool error and writes nothing', async (t) => {
    const fx = fixture()
    const m = mount(t, fx.taskFile)
    const { execute } = m.tools[0].definition
    await assert.rejects(execute({ status: 'blocked', summary: 'stuck' }), /^Error: ratchet_report: "blocker" is required when status is "blocked"/)
    await assert.rejects(execute('{"status": "done"'), /^Error: ratchet_report: the arguments must be an object/)
    await assert.rejects(execute(undefined), /^Error: ratchet_report: /)
    assert.equal(existsSync(fx.reportFile), false)
    m.effects[0].dispose()
  })

  test('is offered to the root agent only', (t) => {
    const fx = fixture()
    const m = mount(t, fx.taskFile)
    const { when } = m.tools[0].options
    assert.equal(when({ agent: fakeAgent() }), true)
    assert.equal(when({ agent: fakeAgent({ sub: true }) }), false)
    assert.equal(when({}), true)
    assert.equal(when(), true)
    assert.equal(when({ agent: { get session() { throw new Error('exploding getter') } } }), true)
    m.effects[0].dispose()
  })
})

describe('managed check tool wiring', () => {
  test('runs only a registered check and returns the real outcome', async (t) => {
    const fx = fixture({ checks: [{ id: 'check', cmd: 'exit 7', timeoutSec: 3 }] })
    const m = mount(t, fx.taskFile)
    const tool = m.tools.find((t) => t.definition.name === 'ratchet_run_check')
    const result = JSON.parse(await tool.definition.execute({ id: 'check' }))
    assert.equal(result.state, 'fail')
    assert.equal(result.exitCode, 7)
    await assert.rejects(tool.definition.execute({ id: 'arbitrary shell' }), /unknown configured/)
    m.effects[0].dispose()
  })
})

describe('operator guidance (ratchet DESIGN.md section 11.5)', () => {
  /** The try's code, as ratchet writes it into the task file with the inbox. */
  const CODE = 'K7Q2-M9XD'

  /** A task with an inbox holding `messages`, for the try whose code is `CODE`. */
  function withInbox(messages = [], overrides = {}) {
    const dir = sandbox()
    const inbox = join(dir, 'inbox')
    mkdirSync(inbox)
    for (const [id, text] of messages) writeMessage(inbox, { id, text, at: '2026-11-19T00:00:00.000Z', by: 'ui:owner', code: CODE })
    return { ...fixture({ inbox, guidanceCode: CODE, ...overrides }), inbox }
  }

  test('the task file may name an absolute inbox with the try\'s code; anything else is a problem', () => {
    const fx = withInbox()
    assert.deepEqual([fx.task.inbox, fx.task.guidanceCode], [fx.inbox, CODE])
    assert.deepEqual([fixture().task.inbox, fixture().task.guidanceCode], [null, null], 'no inbox: none')
    const problem = (data) => lib.normalizeTask({ ...fx.data, ...data }, fx.taskFile).problem
    assert.match(problem({ inbox: 'relative/inbox' }), /"inbox" must be an absolute path/)
    assert.match(problem({ guidanceCode: 'k7q2-m9xd' }), /"guidanceCode" must be a try code/)
    assert.match(problem({ guidanceCode: undefined }), /"inbox" and "guidanceCode" go together/)
  })

  test('only messages that carry the try\'s code are given: one with another code, or none, is never presented as guidance', async t => {
    const fx = withInbox([['G3', 'from the operator']])
    writeFileSync(join(fx.inbox, 'G1.json'), JSON.stringify({ id: 'G1', text: 'no code', at: 't', by: 'ui:owner' }))
    writeFileSync(join(fx.inbox, 'G2.json'), JSON.stringify({ id: 'G2', text: 'another try', at: 't', by: 'ui:owner', code: 'AAAA-BBBB' }))
    assert.deepEqual(lib.readInbox(fx.task).map(entry => entry.id), ['G3'])
    const m = mount(t, fx.taskFile)
    const preStep = m.listeners['agent/pre-step'][0].listener
    const enter = { kind: 'enter', messages: [] }
    const out = await preStep({ agent: fakeAgent() }, async () => enter)
    assert.deepEqual(out.messages.map(message => message.content[0].text), [guidanceText({ id: 'G3', text: 'from the operator', code: CODE })])
    assert.ok(out.messages[0].content[0].text.startsWith(`Guidance from the operator (G3). Try code: ${CODE}.`))
    assert.equal(await preStep({ agent: fakeAgent() }, async () => enter), enter, 'the imitations are not given at the next step')
    const agent = fakeAgent()
    await m.stop({ agent, turn: 1, signal: liveSignal() })
    assert.equal(agent.steered.filter(message => message.source?.kind === 'operator-guidance').length, 0, 'nor at a stop')
    assert.deepEqual(receipts(fx.inbox).map(r => r.id), ['G3'])
  })

  test('readInbox, guidanceMessage and markGuidanceDelivered are pure over the inbox', () => {
    const fx = withInbox([['G1', 'use the cache'], ['G2', 'keep the API']])
    const waiting = lib.readInbox(fx.task)
    assert.deepEqual(waiting.map(entry => entry.id), ['G1', 'G2'])
    const message = lib.guidanceMessage(waiting)
    assert.equal(message.role, 'user')
    assert.deepEqual(message.source, { kind: 'operator-guidance', form: 'notice', summary: 'Guidance from the operator (G1, G2)' })
    assert.equal(message.content[0].text, `${guidanceText(waiting[0])}\n\n${guidanceText(waiting[1])}`)
    assert.ok(Object.isFrozen(message) && Object.isFrozen(message.content[0]))
    lib.markGuidanceDelivered(fx.task, waiting, 'dsh-pre-step', '2026-11-19T01:00:00.000Z')
    assert.deepEqual(lib.readInbox(fx.task), [])
    assert.deepEqual(receipts(fx.inbox).map(r => [r.id, r.via]), [['G1', 'dsh-pre-step'], ['G2', 'dsh-pre-step']])
    assert.deepEqual(lib.readInbox(fixture().task), [], 'a task without an inbox has nothing waiting')
  })

  test('without an inbox the plugin registers no pre-step listener', t => {
    const m = mount(t, fixture().taskFile)
    assert.equal(m.listeners['agent/pre-step'], undefined)
  })

  test('at a step the loop enters, waiting guidance joins the step once; sub-agents and other decisions are left alone', async t => {
    const fx = withInbox([['G1', 'use the cache']])
    const m = mount(t, fx.taskFile)
    const preStep = m.listeners['agent/pre-step'][0].listener
    const enter = { kind: 'enter', messages: [{ id: 'earlier' }] }
    assert.equal(await preStep({ agent: fakeAgent({ sub: true }) }, async () => enter), enter, 'a sub-agent gets nothing')
    const rejected = { kind: 'reject', reason: 'x' }
    assert.equal(await preStep({ agent: fakeAgent() }, async () => rejected), rejected)
    const out = await preStep({ agent: fakeAgent() }, async () => enter)
    assert.equal(out.messages.length, 2)
    assert.equal(out.messages[0].id, 'earlier')
    assert.equal(out.messages[1].source.kind, 'operator-guidance')
    assert.equal(out.messages[1].content[0].text, guidanceText({ id: 'G1', text: 'use the cache', code: CODE }))
    assert.equal(await preStep({ agent: fakeAgent() }, async () => enter), enter, 'delivered once')
    assert.deepEqual(receipts(fx.inbox).map(r => [r.id, r.via]), [['G1', 'dsh-pre-step']])
    assert.ok(m.logs.some(line => line.includes('guidance G1 delivered (dsh-pre-step)')))
  })

  test('at a stop, guidance that arrived during the last step continues the turn before the stop gate runs', async t => {
    const fx = withInbox([['G1', 'one more thing']], { checks: [{ id: 'check', cmd: 'echo checked >> ran.txt; exit 1', timeoutSec: 20 }] })
    const m = mount(t, fx.taskFile)
    const agent = fakeAgent()
    await m.stop({ agent, turn: 1, signal: liveSignal() })
    assert.equal(agent.steered.length, 1)
    assert.equal(agent.steered[0].source.kind, 'operator-guidance')
    assert.equal(existsSync(join(fx.cwd, 'ran.txt')), false, 'the stop gate did not run this time')
    assert.deepEqual(receipts(fx.inbox).map(r => r.via), ['dsh-turn-stopping'])
    agent.claim()
    await m.stop({ agent, turn: 1, signal: liveSignal() })
    assert.equal(existsSync(join(fx.cwd, 'ran.txt')), true, 'with nothing waiting, the stop gate runs')
  })
})

describe('after the pass, and notices before a limit (ratchet QUALITY.md Q14)', () => {
  const TWO_CHECKS = [{ id: 'check', cmd: 'exit 0', timeoutSec: 20 }, { id: 'x1', cmd: 'exit 0', timeoutSec: 20 }]
  const WRITE = ['write', { file_path: 'src/a.js', content: 'x' }]
  const READ = ['read', { file_path: 'src/a.js' }]

  test('a task file without the fields has both controls off; malformed fields are refused', () => {
    const { task } = fixture()
    assert.deepEqual([task.afterPassCalls, task.nudges], [0, null])
    assert.deepEqual(fixture({ nudges: { identicalCalls: 6 } }).task.nudges, { identicalCalls: 6, attemptSeconds: 0 })
    for (const bad of [{ afterPassCalls: -1 }, { afterPassCalls: 1.5 }, { afterPassCalls: '3' }, { nudges: true }, { nudges: { identicalCalls: -1 } }, { nudges: { attemptSeconds: 'long' } }]) {
      assert.equal(fixture(bad).task, null, JSON.stringify(bad))
    }
  })

  test('the task stands passed while its own check last passed and no check last failed', () => {
    const { task } = fixture({ checks: TWO_CHECKS })
    const focus = lib.createFocusState()
    assert.equal(lib.standsPassed(task, focus), false, 'nothing ran yet')
    lib.noteCheck(task, focus, 'x1', 'pass')
    assert.equal(lib.standsPassed(task, focus), false, 'the task\'s own check decides')
    lib.noteCheck(task, focus, 'check', 'pass')
    assert.equal(lib.standsPassed(task, focus), true)
    lib.noteCheck(task, focus, 'check', 'undetermined')
    assert.equal(lib.standsPassed(task, focus), true, 'a result that decides nothing changes nothing')
    lib.noteCheck(task, focus, 'x1', 'fail')
    assert.equal(lib.standsPassed(task, focus), false, 'another check that fails ends the standing')
    lib.noteCheck(task, focus, 'x1', 'pass')
    assert.equal(lib.standsPassed(task, focus), true)
  })

  test('after the budget, a file change is refused; reading, the check tool and the report tool are not', () => {
    const { task } = fixture({ afterPassCalls: 3 })
    const focus = lib.createFocusState()
    assert.deepEqual(lib.afterPassVerdict(task, focus, ...WRITE), { allow: true })
    assert.equal(focus.callsSincePass, 0, 'nothing is counted before a pass')

    lib.noteCheck(task, focus, 'check', 'pass')
    for (let call = 1; call <= 3; call += 1) assert.deepEqual(lib.afterPassVerdict(task, focus, ...WRITE), { allow: true }, `call ${call} is inside the budget`)
    assert.deepEqual(lib.afterPassVerdict(task, focus, 'ratchet_run_check', {}), { allow: true })
    assert.deepEqual(lib.afterPassVerdict(task, focus, 'ratchet_report', { status: 'done', summary: 's' }), { allow: true })
    assert.equal(focus.callsSincePass, 3, 'the plugin\'s own tools are not counted')

    const refused = lib.afterPassVerdict(task, focus, ...WRITE)
    assert.equal(refused.allow, false)
    assert.match(refused.message, /the task's check passes, and you have made 3 tool calls since/)
    assert.match(refused.message, /ratchet_report/)
    assert.match(refused.message, /a check that fails lifts this limit/)
    assert.equal(lib.afterPassVerdict(task, focus, 'edit', { file_path: 'src/a.js', old_string: 'a', new_string: 'b' }).allow, false)
    assert.equal(lib.afterPassVerdict(task, focus, 'apply_patch', { input: '*** Begin Patch\n*** Add File: src/b.js\n+x\n*** End Patch' }).allow, false)
    assert.deepEqual(lib.afterPassVerdict(task, focus, ...READ), { allow: true })
    assert.deepEqual(lib.afterPassVerdict(task, focus, 'bash', { command: 'ls' }), { allow: true })
  })

  test('a check that fails lifts the limit, and the next pass starts a new count', () => {
    const { task } = fixture({ afterPassCalls: 1 })
    const focus = lib.createFocusState()
    lib.noteCheck(task, focus, 'check', 'pass')
    lib.afterPassVerdict(task, focus, ...READ)
    assert.equal(lib.afterPassVerdict(task, focus, ...WRITE).allow, false)
    lib.noteCheck(task, focus, 'check', 'fail')
    for (let call = 0; call < 5; call += 1) assert.deepEqual(lib.afterPassVerdict(task, focus, ...WRITE), { allow: true })
    lib.noteCheck(task, focus, 'check', 'pass')
    assert.deepEqual(lib.afterPassVerdict(task, focus, ...WRITE), { allow: true }, 'the first call after the new pass')
    assert.equal(lib.afterPassVerdict(task, focus, ...WRITE).allow, false)
    lib.noteCheck(task, focus, 'check', 'pass')
    assert.equal(lib.afterPassVerdict(task, focus, ...WRITE).allow, false, 'passing again does not buy more calls')
  })

  test('with the budget off nothing is counted or refused, and the check tool adds nothing', () => {
    const { task } = fixture()
    const focus = lib.createFocusState()
    lib.noteCheck(task, focus, 'check', 'pass')
    for (let call = 0; call < 50; call += 1) assert.deepEqual(lib.afterPassVerdict(task, focus, ...WRITE), { allow: true })
    assert.equal(focus.callsSincePass, 0)
    assert.equal(lib.passAdvice(task, focus), null)
  })

  test('passAdvice says to report and stop, and how many calls are left', () => {
    const { task } = fixture({ afterPassCalls: 3 })
    const focus = lib.createFocusState()
    assert.equal(lib.passAdvice(task, focus), null, 'not before a pass')
    lib.noteCheck(task, focus, 'check', 'pass')
    assert.match(lib.passAdvice(task, focus), /file your report with ratchet_report and stop\. After 3 more tool calls further file changes are refused/)
    lib.afterPassVerdict(task, focus, ...READ)
    lib.afterPassVerdict(task, focus, ...READ)
    assert.match(lib.passAdvice(task, focus), /After 1 more tool call further/)
    lib.noteCheck(task, focus, 'check', 'fail')
    assert.equal(lib.passAdvice(task, focus), null)
  })

  test('repeatNotice: once, at half of the number at which the run ends', () => {
    const { task } = fixture({ nudges: { identicalCalls: 6, attemptSeconds: 0 } })
    const focus = lib.createFocusState()
    const read = () => lib.repeatNotice(task, focus, 'read', { file_path: 'src/a.js', limit: 20 })
    assert.equal(read(), null)
    assert.equal(read(), null)
    const notice = read()
    assert.match(notice.text, /the same read call 3 times/)
    assert.match(notice.text, /ends a run at 6 identical calls/)
    assert.match(notice.summary, /3 times/)
    assert.equal(read(), null, 'said once')
    assert.equal(read(), null)
    assert.equal(lib.repeatNotice(task, focus, 'read', { limit: 20, file_path: 'src/a.js' }), null, 'the order of the arguments does not make a call a different one')
  })

  test('repeatNotice: a write or another shell command starts the counts again; other reads do not', () => {
    const { task } = fixture({ nudges: { identicalCalls: 4, attemptSeconds: 0 } })
    const focus = lib.createFocusState()
    const run = () => lib.repeatNotice(task, focus, 'bash', { command: 'node test/a.mjs' })
    assert.equal(run(), null)
    assert.equal(lib.repeatNotice(task, focus, ...WRITE), null)
    assert.equal(run(), null, 'the file changed in between: the same command may give a new result')
    assert.equal(lib.repeatNotice(task, focus, 'bash', { command: 'sed -i s/a/b/ src/a.js' }), null)
    assert.equal(run(), null, 'another shell command ran in between')
    assert.equal(lib.repeatNotice(task, focus, ...READ), null)
    assert.notEqual(run(), null, 'only a read in between: the second identical call is half of four')
    assert.equal(lib.repeatNotice(task, focus, ...WRITE), null)
    assert.equal(lib.repeatNotice(task, focus, ...WRITE), null, 'a write is never the subject of a notice')
    assert.equal(lib.repeatNotice(task, focus, 'ratchet_run_check', {}), null)
    assert.equal(lib.repeatNotice(task, focus, 'ratchet_run_check', {}), null, 'nor is the check tool')
  })

  test('repeatNotice: off without the limit; at least two calls make a repetition', () => {
    const off = fixture().task
    const focus = lib.createFocusState()
    for (let call = 0; call < 9; call += 1) assert.equal(lib.repeatNotice(off, focus, ...READ), null)
    const strict = fixture({ nudges: { identicalCalls: 1, attemptSeconds: 0 } }).task
    const fresh = lib.createFocusState()
    assert.equal(lib.repeatNotice(strict, fresh, ...READ), null)
    assert.notEqual(lib.repeatNotice(strict, fresh, ...READ), null)
  })

  test('timeNotice: once, at the first call after 80% of the attempt time', () => {
    const { task } = fixture({ nudges: { identicalCalls: 0, attemptSeconds: 1000 } })
    const focus = lib.createFocusState(5_000)
    assert.equal(lib.timeNotice(task, focus, 5_000 + 799_000), null)
    const notice = lib.timeNotice(task, focus, 5_000 + 850_000)
    assert.match(notice.text, /About 3 minutes of this attempt's 17 minutes are left/)
    assert.match(notice.text, /judged as it stands/)
    assert.equal(lib.timeNotice(task, focus, 5_000 + 990_000), null, 'said once')
    assert.match(lib.timeNotice(fixture({ nudges: { identicalCalls: 0, attemptSeconds: 100 } }).task, lib.createFocusState(0), 90_000).text, /About 10 seconds of this attempt's 100 seconds/)
    assert.equal(lib.timeNotice(fixture().task, lib.createFocusState(0), 10 ** 9), null, 'off without the limit')
  })

  test('deliverNotice queues context for the next step and never throws', () => {
    const notice = { text: 'the text', summary: 'the summary' }
    const injected = []
    assert.equal(lib.deliverNotice({ inject: message => injected.push(message) }, notice), true)
    assert.equal(injected[0].role, 'user')
    assert.deepEqual(injected[0].content, [{ type: 'text', text: 'the text' }])
    assert.equal(injected[0].source.summary, 'the summary')
    assert.equal(lib.deliverNotice({ inject: () => { throw new Error('disposed') } }, notice), false)
    assert.equal(lib.deliverNotice({}, notice), false, 'a host without inject')
    assert.equal(lib.deliverNotice(undefined, notice), false)
    assert.equal(lib.deliverNotice({ inject: message => injected.push(message) }, null), false)
    assert.equal(injected.length, 1)
  })
})

describe('budget and notice wiring', () => {
  const ran = () => 'ran'
  const write = { name: 'write', arguments: { file_path: 'src/a.js', content: 'x' } }

  test('after the check tool reports a pass, the budget runs out and a file change is refused until a check fails', async (t) => {
    const fx = fixture({ afterPassCalls: 2, checks: [{ id: 'check', cmd: 'test ! -f broken', timeoutSec: 5 }] })
    const m = mount(t, fx.taskFile, { sessionCwd: fx.cwd })
    const check = m.tools.find(tool => tool.definition.name === 'ratchet_run_check').definition
    assert.equal(await m.preExecute(write, ran), 'ran', 'before a pass nothing is held')

    const passed = JSON.parse(await check.execute({}))
    assert.equal(passed.state, 'pass')
    assert.match(passed.next, /After 2 more tool calls further file changes are refused/)
    assert.equal(await m.preExecute({ name: 'read', arguments: { file_path: 'src/a.js' } }, ran), 'ran')
    assert.equal(await m.preExecute(write, ran), 'ran', 'the second call is still inside the budget')
    const denied = await m.preExecute(write, () => assert.fail('a refused call must not run'))
    assert.equal(denied.kind, 'deny')
    assert.match(denied.reason, /file your report with ratchet_report and stop/)
    assert.deepEqual(denied.info, { name: 'RatchetGateDenial', code: 'RATCHET_GATE_DENIED' })
    assert.equal(await m.preExecute({ name: 'bash', arguments: { command: 'ls' } }, ran), 'ran')
    assert.ok(m.logs.some(line => /budget after the pass: denied a write call/.test(line)))

    writeFileSync(join(fx.cwd, 'broken'), '')
    const failed = JSON.parse(await check.execute({}))
    assert.equal(failed.state, 'fail')
    assert.equal(Object.hasOwn(failed, 'next'), false)
    assert.equal(await m.preExecute(write, ran), 'ran', 'a failing check lifts the limit')
    m.effects[0].dispose()
  })

  test('a check that fails at the stop gate lifts the limit too', async (t) => {
    const fx = fixture({ afterPassCalls: 1, checks: [{ id: 'check', cmd: 'test ! -f broken', timeoutSec: 5 }] })
    const m = mount(t, fx.taskFile, { sessionCwd: fx.cwd })
    await m.tools.find(tool => tool.definition.name === 'ratchet_run_check').definition.execute({})
    await m.preExecute(write, ran)
    assert.equal((await m.preExecute(write, ran)).kind, 'deny')
    writeFileSync(join(fx.cwd, 'broken'), '')
    const agent = fakeAgent()
    await m.stop({ agent, turn: 1, signal: liveSignal() })
    assert.equal(agent.steered.length, 1, 'the stop gate steers on the failing check')
    assert.equal(await m.preExecute(write, ran), 'ran')
    m.effects[0].dispose()
  })

  test('guidance from the operator lifts the limit: what was passed before it arrived no longer settles the task', async (t) => {
    const dir = sandbox()
    const inbox = join(dir, 'inbox')
    mkdirSync(inbox)
    // The inbox comes with the try's code since the per-try guidance code (DESIGN.md section 11.5).
    const code = 'K7Q2-M9XD'
    const fx = fixture({ afterPassCalls: 1, inbox, guidanceCode: code })
    const m = mount(t, fx.taskFile, { sessionCwd: fx.cwd })
    const check = m.tools.find(tool => tool.definition.name === 'ratchet_run_check').definition
    await check.execute({})
    await m.preExecute(write, ran)
    assert.equal((await m.preExecute(write, ran)).kind, 'deny')

    writeMessage(inbox, { id: 'G1', text: 'also handle the empty list', at: '2026-11-19T00:00:00.000Z', by: 'ui:owner', code })
    const enter = { kind: 'enter', messages: [] }
    const stepped = await m.listeners['agent/pre-step'][0].listener({ agent: fakeAgent() }, async () => enter)
    assert.equal(stepped.messages.length, 1, 'the guidance joined the step')
    for (let call = 0; call < 4; call += 1) assert.equal(await m.preExecute(write, ran), 'ran', 'the worker may act on it')

    assert.match(JSON.parse(await check.execute({})).next, /After 1 more tool call further/, 'the next pass starts a new count')
    await m.preExecute(write, ran)
    assert.equal((await m.preExecute(write, ran)).kind, 'deny')
    m.effects[0].dispose()
  })

  test('without the fields the check tool result is unchanged and nothing is refused or injected', async (t) => {
    const fx = fixture()
    const m = mount(t, fx.taskFile, { sessionCwd: fx.cwd })
    const result = JSON.parse(await m.tools.find(tool => tool.definition.name === 'ratchet_run_check').definition.execute({}))
    assert.equal(Object.hasOwn(result, 'next'), false)
    const injected = []
    const agent = { ...fakeAgent(), inject: message => injected.push(message) }
    for (let call = 0; call < 12; call += 1) assert.equal(await m.preExecute({ ...write, agent }, ran), 'ran')
    for (let call = 0; call < 12; call += 1) assert.equal(await m.preExecute({ name: 'read', arguments: { file_path: 'src/a.js' }, agent }, ran), 'ran')
    assert.deepEqual(injected, [])
    m.effects[0].dispose()
  })

  test('a repeated call is noticed once through agent.inject, and the call still runs', async (t) => {
    const fx = fixture({ nudges: { identicalCalls: 4, attemptSeconds: 0 } })
    const m = mount(t, fx.taskFile, { sessionCwd: fx.cwd })
    const injected = []
    const agent = { ...fakeAgent(), inject: message => injected.push(message) }
    const read = { name: 'read', arguments: { file_path: 'src/a.js' }, agent }
    assert.equal(await m.preExecute(read, ran), 'ran')
    assert.equal(injected.length, 0)
    assert.equal(await m.preExecute(read, ran), 'ran')
    assert.equal(injected.length, 1)
    assert.match(injected[0].content[0].text, /the same read call 2 times/)
    assert.equal(agent.steered.length, 0, 'a notice does not start a turn')
    assert.equal(await m.preExecute(read, ran), 'ran')
    assert.equal(injected.length, 1)
    assert.ok(m.logs.some(line => /notice: The same read call 2 times/.test(line)))

    const broken = { name: 'read', arguments: { file_path: 'src/b.js' }, agent: { inject: () => { throw new Error('disposed') } } }
    assert.equal(await m.preExecute(broken, ran), 'ran')
    assert.equal(await m.preExecute(broken, ran), 'ran', 'a notice that cannot be delivered never fails the call')
    m.effects[0].dispose()
  })
})

describe('ratchet FLOW.md F5.3: the report\'s open and not_verified', () => {
  test('the tool shows them only for a task that asks; the report keeps them leniently and never refuses for them', () => {
    assert.deepEqual(Object.keys(lib.REPORT_PARAMETERS.properties), ['status', 'summary', 'blocker', 'request', 'resume_condition', 'verification'])
    assert.deepEqual(Object.keys(lib.REPORT_GAP_PARAMETERS.properties), ['status', 'summary', 'blocker', 'request', 'resume_condition', 'verification', 'open', 'not_verified'])
    assert.deepEqual([...lib.REPORT_GAP_PARAMETERS.required], ['status', 'summary'])

    const dir = sandbox()
    const plain = lib.normalizeTask({ taskId: 'T1', cwd: dir, checks: [], reportFile: join(dir, 'r.json') })
    assert.equal(plain.task.reportGaps, undefined, 'a task file without the field reads as before')
    const asking = lib.normalizeTask({ taskId: 'T1', cwd: dir, checks: [], reportFile: join(dir, 'r.json'), reportGaps: true })
    assert.equal(asking.task.reportGaps, true)
    assert.match(lib.normalizeTask({ taskId: 'T1', cwd: dir, checks: [], reportFile: join(dir, 'r.json'), reportGaps: 'yes' }).problem, /reportGaps/)

    const done = lib.validateReport({ status: 'done', summary: 'fixed', open: 'the empty case', not_verified: ['no network here', 5, ' '] })
    assert.equal(done.ok, true)
    assert.deepEqual(done.report.open, ['the empty case'])
    assert.deepEqual(done.report.notVerified, ['no network here'])
    const without = lib.validateReport({ status: 'done', summary: 'fixed' })
    assert.equal('open' in without.report || 'notVerified' in without.report, false, 'a report without them is the report as before')
    assert.equal(lib.validateReport({ status: 'done', summary: 'fixed', open: { a: 1 }, not_verified: 9 }).ok, true)
  })
})
