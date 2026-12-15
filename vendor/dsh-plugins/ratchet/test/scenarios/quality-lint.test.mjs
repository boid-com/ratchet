/**
 * Acceptance tests for docs/QUALITY.md section Q8 (the task lint), through the CLI: the defect classes of
 * a long-running project are refused before a worker is spent on them, and the planner is told why.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { agent, cleanup, counter, initProject, makeRepo, prompts } from '../helpers/kit.mjs'

after(() => cleanup())

const FILES = {
  'src/add.mjs': 'export const add = (a, b) => a - b\n',
  'test/check-add.mjs': "import { add } from '../src/add.mjs'\nif (add(2, 3) !== 5) process.exit(1)\n",
  '.gitignore': 'build/\n',
}
const CHECK = 'node test/check-add.mjs'

function project({ mode, config = {}, runners = {} } = {}) {
  const repo = makeRepo({ files: FILES })
  initProject(repo, {
    config: {
      roles: { worker: ['w'] },
      runners: { w: agent(repo, 'w', "bump()\nwrite('src/add.mjs', 'export const add = (a, b) => a + b\\n')"), ...runners },
      project: { protected: ['test/**'] },
      ...(mode ? { lint: { tasks: mode } } : {}),
      ...config,
    },
  })
  return repo
}
const add = (repo, extra) => repo.run(['task', 'add', '--title', 'Fix add', '--goal', 'add returns the sum', '--check', CHECK, ...extra])
const lintEvents = (repo) => repo.journal().filter((event) => event.type === 'task.lint')
const contractEvent = (repo, id) => repo.journal().findLast((event) => event.type === 'task.contract' && event.taskId === id)

test('reject: a goal that names the repository is refused before any worker runs', () => {
  const repo = project({ mode: 'reject' })
  const added = add(repo, ['--goal', `Fix add as in ${repo.dir}/src/add.mjs`])
  assert.equal(added.code, 4)
  const task = repo.task('T0001')
  assert.deepEqual([task.status, task.statusReason], ['rejected', 'lint'])
  assert.match(contractEvent(repo, 'T0001').detail, /^names-forbidden-path: the task names the project repository/)
  assert.deepEqual(lintEvents(repo).map((e) => [e.taskId, e.mode, e.problems.map((p) => p.code)]), [['T0001', 'reject', ['names-forbidden-path']]])
  repo.run(['tick'])
  assert.equal(counter(repo, 'w'), 0)
})

test('reject: a required file the scope forbids, and one git ignores', () => {
  const repo = project({ mode: 'reject' })
  assert.equal(add(repo, ['--accept', 'The notes are in `docs/handoffs/add/handoff.md`.', '--scope', 'src/**', '--scope', 'docs/handoffs/add*']).code, 4)
  assert.match(contractEvent(repo, 'T0001').detail, /^artifact-outside-scope: the task asks for docs\/handoffs\/add\/handoff\.md/)
  assert.equal(add(repo, ['--accept', 'A capture is saved as build/captures/add.png.']).code, 4)
  assert.match(contractEvent(repo, 'T0002').detail, /^artifact-ignored: the task asks for build\/captures\/add\.png, which git ignores/)
  assert.equal(add(repo, ['--accept', 'The notes are in `docs/handoffs/add/handoff.md`.', '--scope', 'src/**', '--scope', 'docs/**']).code, 0, 'a scope that reaches the file')
})

test('warn: the problems are journaled and the task is admitted', () => {
  const repo = project({ mode: 'warn' })
  assert.equal(add(repo, ['--accept', 'A capture is saved as build/captures/add.png.']).code, 0)
  assert.equal(repo.task('T0001').status, 'ready')
  assert.deepEqual(lintEvents(repo).map((e) => [e.mode, e.problems[0].code]), [['warn', 'artifact-ignored']])
})

test('off, the default: nothing is looked at', () => {
  const repo = project()
  assert.equal(add(repo, ['--goal', `Fix add as in ${repo.dir}/src/add.mjs`]).code, 0)
  assert.deepEqual(lintEvents(repo), [])
})

test('a sound task passes the lint and is done as before', () => {
  const repo = project({ mode: 'reject' })
  assert.equal(add(repo, ['--accept', 'add(2, 3) is 5', '--scope', 'src/**']).code, 0)
  repo.run(['tick'])
  assert.equal(repo.task('T0001').status, 'accepted')
  assert.deepEqual(lintEvents(repo), [])
})

// A planner whose first plan carries a contract that names a driver nobody wrote, and whose second plan is sound.
const PLANNER = `
const n = bump()
if (n === 1) {
  write('test/logs.test.mjs', "import { spawnSync } from 'node:child_process'\\nprocess.exit(spawnSync('node', ['test/drivers/logs-driver.mjs']).status)\\n")
  out('plan', { tasks: [{ title: 'Teach log crossings', goal: 'a log carries the player', acceptance: ['a log carries the player'], check: { cmd: 'node test/logs.test.mjs' }, contractFiles: ['test/logs.test.mjs'], scope: ['src/**'] }] })
} else {
  write('test/sum.test.mjs', "import { add } from '../src/add.mjs'\\nif (add(1, 1) !== 2) process.exit(1)\\n")
  out('plan', { tasks: [{ title: 'Sum of ones', goal: 'add(1, 1) is 2', acceptance: ['add(1, 1) is 2'], check: { cmd: 'node test/sum.test.mjs' }, contractFiles: ['test/sum.test.mjs'], scope: ['src/**'] }] })
}
`

test('a contract that names a missing protected driver is refused, and the next plan is told why', () => {
  const repo = makeRepo({ files: FILES })
  initProject(repo, {
    config: {
      roles: { worker: ['w'], planner: 'p' },
      runners: { w: agent(repo, 'w', ''), p: agent(repo, 'p', PLANNER, { frontier: true }) },
      project: { protected: ['test/**'] },
      plan: { approval: 'contract-gate', limits: { maxScopeGlobs: 6, maxGoalChars: 1300, maxAcceptance: 5 } },
      lint: { tasks: 'reject' },
      budget: { frontier: { maxCallsPerDay: 100, maxUsdPerDay: 100 } },
    },
  })
  repo.run(['plan'])
  const [first] = repo.tasks()
  assert.deepEqual([first.status, first.statusReason], ['rejected', 'lint'])
  assert.match(contractEvent(repo, first.id).detail, /missing-protected-file: test\/logs\.test\.mjs names test\/drivers\/logs-driver\.mjs, which does not exist and is protected/)

  assert.equal(repo.run(['plan']).code, 0)
  const second = prompts(repo, 'p')[1].prompt
  assert.match(second, /## Tasks of earlier plans that were refused/)
  assert.match(second, /- "Teach log crossings": lint: missing-protected-file: test\/logs\.test\.mjs names test\/drivers\/logs-driver\.mjs/)
  assert.match(second, /## How much one task may ask for/)
  assert.match(second, /at most 6 scope globs, a goal of at most 1300 characters, at most 5 acceptance statements/)
  assert.doesNotMatch(prompts(repo, 'p')[0].prompt, /Tasks of earlier plans that were refused/, 'nothing was refused before the first plan')
  assert.equal(repo.tasks().at(-1).status, 'ready', 'the repaired plan is admitted')
})

test('a planned task over plan.limits is too broad; a person\'s task of the same size is not', () => {
  const wide = `
write('test/wide.test.mjs', "process.exit(1)\\n")
out('plan', { tasks: [{ title: 'Everything', goal: 'do it all', acceptance: ['a', 'b', 'c'], check: { cmd: 'node test/wide.test.mjs' }, contractFiles: ['test/wide.test.mjs'], scope: ['a/**', 'b/**', 'c/**'] }] })
`
  const repo = makeRepo({ files: FILES })
  initProject(repo, {
    config: {
      roles: { worker: ['w'], planner: 'p' },
      runners: { w: agent(repo, 'w', ''), p: agent(repo, 'p', wide, { frontier: true }) },
      project: { protected: ['test/**'] },
      plan: { approval: 'contract-gate', limits: { maxScopeGlobs: 2, maxGoalChars: 0, maxAcceptance: 2 } },
      lint: { tasks: 'reject' },
      budget: { frontier: { maxCallsPerDay: 100, maxUsdPerDay: 100 } },
    },
  })
  repo.run(['plan'])
  const [planned] = repo.tasks()
  assert.equal(planned.statusReason, 'lint')
  assert.match(contractEvent(repo, planned.id).detail, /^too-broad: the task has 3 scope globs \(at most 2\), 3 acceptance statements \(at most 2\)/)
  assert.equal(add(repo, ['--scope', 'a/**', '--scope', 'b/**', '--scope', 'src/**', '--accept', 'a', '--accept', 'b', '--accept', 'c']).code, 0)
})
