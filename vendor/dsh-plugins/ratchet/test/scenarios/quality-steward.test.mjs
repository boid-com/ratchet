/**
 * Acceptance tests for docs/QUALITY.md sections Q3, Q5 and Q6: the steward turns findings into
 * maintenance tasks, and only where the tests can be shown to protect the code.
 *
 * Written from the specification. Every test builds its own repository, drives ratchet through the CLI
 * with scripted fake agents, and asserts on task records, journal events, state.json and git.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { agent, cleanup, initProject, makeRepo, prompts } from '../helpers/kit.mjs'
import { decodeSpec } from '../../src/mutantspec.mjs'

after(() => cleanup())

const js = JSON.stringify

/** Six small functions with real logic, more lines than the fixture's limit of 20. */
const fn = (name, body) => `export function ${name}(a, b) {\n  // ${name}\n${body}\n}\n`
const FIRST = [fn('sum', '  return a + b'), fn('diff', '  return a - b'), fn('larger', '  if (a > b) return a\n  return b')].join('\n')
const SECOND = [fn('smaller', '  if (a < b) return a\n  return b'), fn('product', '  return a * b'), fn('same', '  return a === b')].join('\n')
const SHAPES = `${FIRST}\n${SECOND}`
/** The same behaviour in two files: the first under the limit, re-exporting what moved. */
const SHAPES_SPLIT = `${FIRST}\nexport { smaller, product, same } from './shapes-more.mjs'\n`

/** Pins every function at the values a planted bug changes. */
const STRONG = `import assert from 'node:assert/strict'
import { sum, diff, larger, smaller, product, same } from '../src/shapes.mjs'
assert.equal(sum(2, 3), 5)
assert.equal(diff(5, 3), 2)
assert.equal(larger(2, 3), 3)
assert.equal(larger(3, 2), 3)
assert.equal(larger(2, 2), 2)
assert.equal(smaller(2, 3), 2)
assert.equal(smaller(3, 2), 2)
assert.equal(product(2, 3), 6)
assert.equal(same(2, 2), true)
assert.equal(same(2, 3), false)
console.log('shapes ok')
`
/** Runs the code and asserts nothing a planted bug changes. */
const WEAK = `import { sum, diff, larger, smaller, product, same } from '../src/shapes.mjs'
for (const f of [sum, diff, larger, smaller, product, same]) f(0, 0)
console.log('shapes ran')
`
const ALL_TESTS = 'for f in test/*.test.mjs; do node "$f" || exit 1; done'

/** Splits the file when asked to refactor; writes the strong test when asked for a test. */
const WORKER = `
if (prompt.includes('This task is a refactoring')) {
  write('src/shapes.mjs', ${js(SHAPES_SPLIT)})
  write('src/shapes-more.mjs', ${js(SECOND)})
} else if (prompt.includes('This task is about tests only')) {
  write('test/pins.test.mjs', ${js(STRONG)})
}
`

function project({ tests = STRONG, files = {}, config = {}, worker = WORKER } = {}) {
  const repo = makeRepo({ files: { 'src/shapes.mjs': SHAPES, 'test/shapes.test.mjs': tests, ...files } })
  initProject(repo, {
    config: {
      roles: { worker: ['w'] },
      runners: { w: agent(repo, 'w', worker) },
      project: { protected: ['test/**'], regression: { cmd: ALL_TESTS } },
      plan: { approval: 'contract-gate' },
      health: { maxFileLines: 20, exclude: ['test/**'] },
      stewardship: { enabled: true, tests: { map: [{ sources: ['src/**'], cmd: ALL_TESTS, timeoutSec: 60 }] }, mutation: { sample: 12 } },
      ...config,
    },
  })
  return repo
}

const events = (repo, type) => repo.journal().filter((event) => event.type === type)
const stewardTasks = (repo) => repo.tasks().filter((task) => task.origin === 'steward')

test('off by default: no measurement, no task, and the tick is idle', () => {
  const repo = project({ config: { stewardship: { enabled: false } } })
  repo.run(['tick'])
  assert.deepEqual(events(repo, 'health.measured'), [])
  assert.deepEqual(repo.tasks(), [])
  assert.equal(events(repo, 'tick.idle').length, 1)
})

test('an oversize file whose tests catch the planted bugs becomes a refactoring task, which a worker completes', () => {
  const repo = project()
  repo.run(['tick'])

  const [measured] = events(repo, 'health.measured')
  assert.equal(measured.oversize, 1)
  const [protection] = events(repo, 'protection.measured')
  assert.equal(protection.path, 'src/shapes.mjs')
  assert.equal(protection.state, 'measured')
  assert.ok(protection.score >= 0.6, `licensed: ${protection.score}`)

  const [task] = stewardTasks(repo)
  assert.equal(task.profile, 'refactorer')
  assert.equal(task.status, 'ready')
  assert.deepEqual(task.finding, { kind: 'oversize', key: 'oversize:src/shapes.mjs', paths: ['src/shapes.mjs'] })
  assert.match(task.check.cmd, /health-check\.mjs max-lines 20 --max-tokens \d+ src\/shapes\.mjs$/)
  assert.deepEqual(task.contract.files, [], 'its check is the supervisor\'s assertion; there is no contract file')
  assert.deepEqual(events(repo, 'steward.task').map((e) => [e.taskId, e.kind, e.profile, e.admitted]), [[task.id, 'oversize', 'refactorer', true]])
  assert.equal(repo.readState('state.json').steward.commit, repo.rev('ratchet/integration'))

  repo.run(['tick'])
  const done = repo.task(task.id)
  assert.equal(done.status, 'accepted', JSON.stringify(done.attempts.at(-1)))
  assert.match(prompts(repo, 'w')[0].prompt, /This task is a refactoring/)
  assert.equal(repo.show('ratchet/integration', 'src/shapes-more.mjs'), SECOND.trim())
  assert.equal(stewardTasks(repo).length, 1, 'the finding is gone: no further task')
  assert.equal(events(repo, 'health.measured').at(-1).oversize, 0)
})

test('the same finding is not made into a task twice', () => {
  const repo = project({ worker: '' })
  repo.run(['tick'])
  repo.run(['tick'])
  repo.run(['tick'])
  assert.equal(stewardTasks(repo).length, 1)
  assert.equal(events(repo, 'steward.task').length, 1)
})

test('code the tests do not protect is not refactored: a test is asked for first, then the refactoring follows', () => {
  const repo = project({ tests: WEAK })
  repo.run(['tick'])

  const [protection] = events(repo, 'protection.measured')
  assert.ok(protection.score < 0.6, `not licensed: ${protection.score}`)
  const [task] = stewardTasks(repo)
  assert.equal(task.profile, 'test-steward', 'no refactoring of unprotected code')
  assert.deepEqual(task.scope, ['test/**'])
  assert.equal(task.finding.kind, 'survivor')
  assert.deepEqual(task.finding.paths, ['src/shapes.mjs'])
  const encoded = /protection-check\.mjs caught --spec (\S+)$/.exec(task.check.cmd)[1]
  const { spec } = decodeSpec(encoded)
  assert.equal(spec.mutant.path, 'src/shapes.mjs')
  assert.equal(spec.cmd, ALL_TESTS)
  assert.match(task.goal, /No test notices this bug in src\/shapes\.mjs/)
  assert.ok(repo.readState('state.json').steward.skipped.some((entry) => entry.key === 'oversize:src/shapes.mjs') === false, 'the finding waits for its test task, it was not given up')

  // The worker writes a test that pins the behaviour; the planted bug is now caught.
  repo.run(['tick'])
  assert.equal(repo.task(task.id).status, 'accepted', JSON.stringify(repo.task(task.id).attempts.at(-1)))
  assert.match(prompts(repo, 'w')[0].prompt, /This task is about tests only/)
  assert.equal(repo.show('ratchet/integration', 'test/pins.test.mjs'), STRONG.trim())

  // On the new tip the file is measured again, is licensed, and the refactoring is made and done.
  const refactor = stewardTasks(repo).find((entry) => entry.profile === 'refactorer')
  assert.ok(refactor, 'the refactoring follows once the tests protect the file')
  assert.ok(events(repo, 'protection.measured').at(-1).score >= 0.6)
  repo.run(['tick'])
  assert.equal(repo.task(refactor.id).status, 'accepted', JSON.stringify(repo.task(refactor.id).attempts.at(-1)))
})

test('a file nothing is known to protect is left alone, and the reason is recorded', () => {
  const repo = project({ config: { stewardship: { enabled: true, tests: { map: [] } } } })
  repo.run(['tick'])
  assert.deepEqual(stewardTasks(repo), [])
  assert.deepEqual(events(repo, 'protection.measured').map((e) => [e.state, e.reason, e.score]), [['unknown', 'no-check', null]])
  assert.deepEqual(repo.readState('state.json').steward.skipped, [{ key: 'oversize:src/shapes.mjs', reason: 'protection-unknown' }])
  const [result] = events(repo, 'steward.result')
  assert.deepEqual([result.findings, result.minted, result.skipped], [1, [], 1])
})

test('a refactoring that changes behaviour is rejected by the suite in its own gate', () => {
  const broken = SHAPES_SPLIT.replace('return a + b', 'return a - b')
  const repo = project({ worker: `write('src/shapes.mjs', ${js(broken)})\nwrite('src/shapes-more.mjs', ${js(SECOND)})` })
  repo.run(['tick'])
  repo.run(['tick'])
  const [task] = stewardTasks(repo)
  assert.equal(task.attempts[0].outcome, 'gate-fail')
  assert.equal(repo.rev('ratchet/integration'), repo.rev('main'))
})

/** Pins the first three functions; the three that follow have no test at all. */
const HALF = `import assert from 'node:assert/strict'
import { sum, diff, larger } from '../src/shapes.mjs'
assert.equal(sum(2, 3), 5)
assert.equal(diff(5, 3), 2)
assert.equal(larger(2, 3), 3)
assert.equal(larger(3, 2), 3)
console.log('half ok')
`
/** The other way to split the file: the tested half moves out, the untested half stays where it is. */
const TESTED_MOVED = `export { sum, diff, larger } from './shapes-first.mjs'\n\n${SECOND}`
const MOVE_TESTED = `write('src/shapes.mjs', ${js(TESTED_MOVED)})\nwrite('src/shapes-first.mjs', ${js(FIRST)})`
/** A project whose file is half tested: 2 of its 6 planted bugs are caught, which the threshold here licenses. */
const halfTested = (worker, minProtection = 0.3) => project({
  tests: HALF,
  worker,
  config: { stewardship: { enabled: true, refactor: { minProtection }, tests: { map: [{ sources: ['src/**'], cmd: ALL_TESTS, timeoutSec: 60 }] }, mutation: { sample: 12 } } },
})
const gateReceipt = (repo, id, attempt = 1) => JSON.parse(readFileSync(repo.state('evidence', id, String(attempt), 'gate.json'), 'utf8'))

test('a refactoring that moves code no test covers is refused in its own gate, although the whole suite passes', () => {
  // The licence of the file as a whole is a sample. WORKER moves exactly the half no test runs.
  const repo = halfTested(WORKER)
  repo.run(['tick'])
  const [task] = stewardTasks(repo)
  assert.equal(task.profile, 'refactorer', JSON.stringify(events(repo, 'protection.measured')))
  repo.run(['tick'])

  const attempt = repo.task(task.id).attempts[0]
  assert.equal(attempt.outcome, 'gate-fail')
  const gate = gateReceipt(repo, task.id)
  assert.equal(gate.check.state, 'pass', 'the file is short enough')
  assert.equal(gate.regression.state, 'pass', 'and every test passes: none of them runs the moved code')
  assert.deepEqual([gate.licence.state, gate.licence.score, gate.licence.caught, gate.licence.paths, gate.licence.minProtection], ['fail', 0, 0, ['src/shapes.mjs'], 0.3])
  assert.equal(gate.licence.survived, 3, 'the three planted bugs of the moved half')
  assert.match(attempt.feedback, /^gate-fail: this refactoring moved or changed code that the tests do not protect \(0 of 3 planted mistakes were noticed; at least 30% must be\)/)
  assert.match(attempt.feedback, /^- src\/shapes\.mjs:25 arithmetic: "\*" became "\/" in "return a \* b"$/m)
  assert.match(attempt.feedback, /Move or change only code that the tests cover/)
  assert.equal(repo.rev('ratchet/integration'), repo.rev('main'), 'nothing of it was integrated')

  // What the gate measured is now the file's protection record: the steward will ask for tests of those lines.
  const record = repo.readState('state.json').protection['src/shapes.mjs']
  assert.equal(record.score, 0)
  assert.deepEqual(record.survivors.map((survivor) => survivor.line), [19, 25, 30])
  // The whole file once, for the task; then the moved lines, once per attempt the gate refused.
  const measured = events(repo, 'protection.measured').map((event) => [event.path, event.sample, event.score])
  assert.deepEqual(measured[0], ['src/shapes.mjs', 6, 0.333])
  assert.ok(measured.length >= 2 && measured.slice(1).every((entry) => entry.join() === 'src/shapes.mjs,3,0'), JSON.stringify(measured))
})

test('the same refactoring task is accepted when it moves the code the tests cover', () => {
  const repo = halfTested(MOVE_TESTED)
  repo.run(['tick'])
  repo.run(['tick'])
  const [task] = stewardTasks(repo)
  assert.equal(task.status, 'accepted', JSON.stringify(task.attempts.at(-1)))
  const gate = gateReceipt(repo, task.id)
  // Two of the three planted bugs of the moved half are caught; the third changes nothing a test could see.
  assert.deepEqual([gate.licence.state, gate.licence.caught, gate.licence.survived, gate.licence.score], ['pass', 2, 1, 0.667])
  assert.equal(repo.show('ratchet/integration', 'src/shapes-first.mjs'), FIRST.trim())
})

test('with the licence switched off the gate asks a refactoring for nothing beyond the suite', () => {
  const repo = halfTested(WORKER, 0)
  repo.run(['tick'])
  repo.run(['tick'])
  const [task] = stewardTasks(repo)
  assert.equal(task.status, 'accepted', JSON.stringify(task.attempts.at(-1)))
  assert.equal(Object.hasOwn(gateReceipt(repo, task.id), 'licence'), false)
})

test('joining lines does not pass the size check: the tokens are counted too', () => {
  const squashed = SHAPES.split('\n').filter((line) => line.trim() !== '').join(' ').replaceAll('// ', '/* ').replace(/\/\* (\w+)/g, '/* $1 */')
  const repo = project({ worker: `write('src/shapes.mjs', ${js(`${squashed}\n`)})` })
  repo.run(['tick'])
  repo.run(['tick'])
  const [task] = stewardTasks(repo)
  assert.equal(task.attempts[0].outcome, 'gate-fail', 'one long line is still the same amount of code')
})

test('ratchet health reports sizes, duplicated blocks and findings, takes no lock and changes nothing', () => {
  const repo = project({ config: { stewardship: { enabled: false } } })
  const before = repo.journal().length
  const report = repo.json(['health'])
  assert.equal(report.commit, repo.rev('ratchet/integration'))
  assert.deepEqual(report.totals, { files: 1, lines: SHAPES.split('\n').length - 1, duplicatedLines: report.totals.duplicatedLines })
  assert.deepEqual(report.oversize, [{ path: 'src/shapes.mjs', lines: report.totals.lines }])
  assert.deepEqual(report.findings.filter((finding) => finding.kind === 'oversize'), [{ kind: 'oversize', key: 'oversize:src/shapes.mjs', paths: ['src/shapes.mjs'] }])
  const text = repo.run(['health'])
  assert.equal(text.code, 0)
  assert.match(text.stdout, /1 source files, \d+ lines/)
  assert.match(text.stdout, /1 file\(s\) with more than 20 lines/)
  assert.match(text.stdout, /src\/shapes\.mjs {2}\(over the limit\)/)
  assert.equal(repo.journal().length, before, 'nothing was journaled')
  assert.deepEqual(repo.tasks(), [])
  assert.equal(repo.json(['health', '--commit', 'main']).commit, repo.rev('main'))
  assert.notEqual(repo.run(['health', '--commit', 'no-such-ref']).code, 0)
})

test('ratchet protection measures one file, records the result and names what was not caught', () => {
  const strong = project({ config: { stewardship: { enabled: false, tests: { map: [{ sources: ['src/**'], cmd: ALL_TESTS, timeoutSec: 60 }] } } } })
  const good = strong.json(['protection', 'src/shapes.mjs', '--sample', '12'])
  assert.equal(good.state, 'measured')
  assert.ok(good.score >= 0.6)
  assert.equal(strong.readState('state.json').protection['src/shapes.mjs'].score, good.score)
  assert.deepEqual(events(strong, 'protection.measured').map((e) => e.path), ['src/shapes.mjs'])

  const weak = project({ tests: WEAK, config: { stewardship: { enabled: false, tests: { map: [{ sources: ['src/**'], cmd: ALL_TESTS, timeoutSec: 60 }] } } } })
  const shown = weak.run(['protection', 'src/shapes.mjs', '--sample', '12'])
  assert.equal(shown.code, 0, shown.stderr)
  assert.match(shown.stdout, /of \d+ planted bugs the tests caught 0 \(protection 0\)/)
  assert.match(shown.stdout, /not caught: src\/shapes\.mjs:\d+ /)

  const unknown = project({ config: { stewardship: { enabled: false, tests: { map: [] } } } })
  const none = unknown.run(['protection', 'src/shapes.mjs'])
  assert.equal(none.code, 4, 'no number is an answer of "no"')
  assert.match(none.stdout, /protection unknown \(no-check\)/)
  assert.match(none.stdout, /stewardship\.tests\.map/)
})

test('a block that exists in two source files becomes a task to keep it in one place', () => {
  const block = Array.from({ length: 10 }, (_, i) => `  total = total + values[${i}] * weight + offset${i % 3}`).join('\n')
  const scorer = (name) => `export function ${name}(values, weight) {\n  let total = 0\n  const offset0 = 1, offset1 = 2, offset2 = 3\n${block}\n  return total\n}\n`
  const files = { 'src/shapes.mjs': scorer('scoreA'), 'src/other.mjs': scorer('scoreB'), 'test/shapes.test.mjs': `import assert from 'node:assert/strict'\nimport { scoreA } from '../src/shapes.mjs'\nimport { scoreB } from '../src/other.mjs'\nconst v = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]\nassert.equal(scoreA(v, 2), 129)\nassert.equal(scoreB(v, 3), 184)\n` }
  const shared = `export function score(values, weight) {\n  let total = 0\n  const offset0 = 1, offset1 = 2, offset2 = 3\n${block}\n  return total\n}\n`
  const worker = `
write('src/score.mjs', ${js(shared)})
write('src/shapes.mjs', "import { score } from './score.mjs'\\nexport const scoreA = score\\n")
write('src/other.mjs', "import { score } from './score.mjs'\\nexport const scoreB = score\\n")
`
  const repo = project({ files, worker, config: { health: { maxFileLines: 400, exclude: ['test/**'], clone: { mode: 'mild', minLines: 8, minTokens: 40 } } } })
  // One protection measurement per run: the first tick measures one file and leaves work for the next.
  repo.run(['tick'])
  assert.deepEqual(stewardTasks(repo), [])
  assert.equal(repo.readState('state.json').steward.more, true)
  assert.equal(events(repo, 'protection.measured').length, 1)
  repo.run(['tick'])
  assert.equal(events(repo, 'protection.measured').length, 2)
  const [task] = stewardTasks(repo)
  assert.ok(task, JSON.stringify(repo.readState('state.json').steward))
  assert.equal(task.profile, 'refactorer')
  assert.equal(task.finding.kind, 'clone')
  assert.deepEqual(task.finding.paths, ['src/other.mjs', 'src/shapes.mjs'])
  assert.match(task.check.cmd, /health-check\.mjs clones --max-duplicated-lines \d+ src\/other\.mjs src\/shapes\.mjs$/)
  repo.run(['tick'])
  assert.equal(repo.task(task.id).status, 'accepted', JSON.stringify(repo.task(task.id).attempts.at(-1)))
})
