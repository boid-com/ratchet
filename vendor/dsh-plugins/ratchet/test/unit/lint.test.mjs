/**
 * Unit tests for src/lint.mjs (docs/QUALITY.md section Q8): the defects of a task the supervisor can see
 * without running anything. Each case is a defect class of a long-running project.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { LINT_CODES, asRepoPath, lintTask, lintText, pathsInCode, pathsInProse } from '../../src/lint.mjs'

const TASK = {
  id: 'T0001', title: 'Teach log crossings', goal: 'The player can ride a moving log.', acceptance: ['a log carries the player'],
  check: { cmd: 'node test/logs.test.mjs', timeoutSec: 60 }, extraChecks: [], scope: ['game/**'], origin: 'planner',
}
const TREE = new Set(['game/player.gd', 'test/logs.test.mjs', 'test/helpers/driver.gd', 'docs/handoffs/README.md'])
const facts = (extra = {}) => ({
  exists: (path) => TREE.has(path),
  isProtected: (path) => path.startsWith('test/'),
  isIgnored: (path) => path.startsWith('build/'),
  forbiddenTexts: ['/home/someone/projects/game', '/home/someone/projects/game/.ratchet'],
  ...extra,
})
const codes = (task, extra) => lintTask({ ...TASK, ...task }, facts(extra)).map((problem) => problem.code)

test('a sound task has no problems', () => {
  assert.deepEqual(lintTask(TASK, facts({ contractTexts: { 'test/logs.test.mjs': "spawn('godot', ['--script', 'test/helpers/driver.gd'])" } })), [])
})

test('asRepoPath: a relative path with a directory and an extension', () => {
  assert.equal(asRepoPath('test/contracts/m03-course.gd'), 'test/contracts/m03-course.gd')
  assert.equal(asRepoPath('./game/a.gd'), 'game/a.gd')
  assert.equal(asRepoPath('res://game/levels/jungle.tscn'), 'game/levels/jungle.tscn')
  for (const word of ['player.gd', 'game/player', '/abs/game/a.gd', '../game/a.gd', 'game/../a.gd', 'https://example.com/a.js', 'a b/c.gd', 'node:fs', '--flag=x/y.z w']) {
    assert.equal(asRepoPath(word), null, word)
  }
})

test('pathsInCode: string literals shaped like repository paths', () => {
  const code = "import x from '../src/a.mjs'\nspawn('godot', ['--script', \"test/contracts/driver.gd\", `res://game/main.tscn`])\nconst t = 'not a path'\nconst again = 'test/contracts/driver.gd'\n"
  assert.deepEqual(pathsInCode(code), ['test/contracts/driver.gd', 'game/main.tscn'])
})

test('pathsInProse: backticked words and bare path-shaped words, without trailing punctuation', () => {
  const prose = 'Write the handoff to `docs/handoffs/route/handoff.md`, update docs/stage-status.md. See (game/routes/first_route.gd) and the M03 lab; ratio 3/4.5 is not a path.'
  assert.deepEqual(pathsInProse(prose), ['docs/handoffs/route/handoff.md', 'docs/stage-status.md', 'game/routes/first_route.gd'])
  assert.deepEqual(pathsInProse('Nothing here names a file.'), [])
})

test('a contract test that names a driver nobody committed (T0031, T0033, T0035, T0053, T0057, T0059)', () => {
  const contractTexts = { 'test/course.test.mjs': "run(['--script', 'test/contracts/m03-course-fall-platform.gd'])\nrun(['--script', 'test/helpers/driver.gd'])" }
  const problems = lintTask(TASK, facts({ contractTexts }))
  assert.deepEqual(problems.map((p) => p.code), ['missing-protected-file'])
  assert.match(problems[0].message, /test\/course\.test\.mjs names test\/contracts\/m03-course-fall-platform\.gd, which does not exist and is protected/)
})

test('a missing file the worker may create is not a defect of the contract', () => {
  const contractTexts = { 'test/course.test.mjs': "load('game/routes/new_route.gd')" }
  assert.deepEqual(lintTask(TASK, facts({ contractTexts })), [])
})

test('a required file the scope does not allow (T0045: a handoff below a directory the glob does not reach)', () => {
  const task = { acceptance: ['The handoff `docs/handoffs/default-route-launch/handoff.md` describes the launch.'], scope: ['game/**', 'docs/handoffs/default-route-launch*'] }
  const problems = lintTask({ ...TASK, ...task }, facts())
  assert.deepEqual(problems.map((p) => p.code), ['artifact-outside-scope'])
  assert.match(problems[0].message, /no glob of its scope \(game\/\*\*, docs\/handoffs\/default-route-launch\*\) allows/)
  assert.deepEqual(codes({ ...task, scope: ['game/**', 'docs/handoffs/**'] }), [], 'a scope that reaches it')
  assert.deepEqual(codes({ ...task, scope: [] }), [], 'no scope, no restriction')
})

test('a file that exists is something to read, not something to create', () => {
  assert.deepEqual(codes({ goal: 'Follow docs/handoffs/README.md and extend game/player.gd.', scope: ['game/**'] }), [])
})

test('a required file under a protected glob cannot be created by the worker', () => {
  assert.deepEqual(codes({ goal: 'Add test/logs/extra.test.mjs.' }), ['artifact-outside-scope'])
})

test('a required artifact git ignores (T0005, T0012, T0023)', () => {
  assert.deepEqual(codes({ goal: 'The capture is saved as `build/captures/route.mp4`.', scope: [] }), ['artifact-ignored'])
})

test('a goal that names the repository or the supervisor directory (six trespass kills)', () => {
  assert.deepEqual(codes({ goal: 'Fetch the candidate from /home/someone/projects/game and compare.' }), ['names-forbidden-path'])
  assert.deepEqual(codes({ check: { cmd: 'cd /home/someone/projects/game && node test/logs.test.mjs', timeoutSec: 60 } }), ['names-forbidden-path'])
  assert.deepEqual(codes({ acceptance: ['The evidence is under .ratchet/evidence.'] }), ['names-forbidden-path'])
  assert.deepEqual(codes({ goal: 'The ratchet supervisor accepts the change.' }), [], 'the word alone is not a path')
})

test('a hidden check is never read for forbidden text', () => {
  const extraChecks = [{ id: 'V1', cmd: 'node /home/someone/projects/game/.ratchet/heldout/x.mjs', timeoutSec: 30, origin: 'verifier' }]
  assert.deepEqual(codes({ extraChecks }), [])
})

test('too-broad binds planned tasks only, and only where a limit is set', () => {
  const big = { scope: ['a/**', 'b/**', 'c/**', 'd/**', 'e/**', 'f/**', 'g/**'], goal: 'x'.repeat(1400), acceptance: ['1', '2', '3', '4', '5', '6'] }
  const limits = { maxScopeGlobs: 6, maxGoalChars: 1300, maxAcceptance: 5 }
  const problems = lintTask({ ...TASK, ...big }, facts({ limits }))
  assert.deepEqual(problems.map((p) => p.code), ['too-broad'])
  assert.match(problems[0].message, /7 scope globs \(at most 6\), a goal of 1400 characters \(at most 1300\), 6 acceptance statements \(at most 5\)/)
  assert.deepEqual(codes(big), [], 'no limits configured')
  assert.deepEqual(codes(big, { limits: { maxScopeGlobs: 0, maxGoalChars: 0, maxAcceptance: 0 } }), [], '0 means no limit')
  assert.deepEqual(codes({ ...big, origin: 'human' }, { limits }), [], 'a person may ask for what they want')
})

test('lintText and the codes', () => {
  assert.deepEqual([...LINT_CODES], ['names-forbidden-path', 'missing-protected-file', 'artifact-outside-scope', 'artifact-ignored', 'too-broad'])
  assert.equal(lintText([{ code: 'a', message: 'one' }, { code: 'b', message: 'two' }]), 'a: one; b: two')
  assert.equal(lintText([]), '')
})


test('T1-2 forbidden task paths use the monitor spelling and path boundaries', () => {
  assert.deepEqual(codes({ title: 'Read /HOME/SOMEONE/PROJECTS/GAME/src/a.mjs' }), ['names-forbidden-path'])
  assert.deepEqual(codes({ goal: 'Read /home/someone/projects/game-old/src/a.mjs' }), [])
  assert.deepEqual(codes({ goal: 'Read /home/someone/projects/game/.ratchet/tasks/A.json' }), ['names-forbidden-path'])
  assert.deepEqual(codes({ goal: 'Read /tmp/.RATCHET/tasks/A.json' }), ['names-forbidden-path'])
})
