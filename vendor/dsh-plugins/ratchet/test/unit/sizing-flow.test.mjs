// Task sizing end to end (DESIGN.md section 7.8), through the CLI with scripted agents: rule 4b at
// admission, the budget in the brief, a split after two capacity kills, the task-too-large escalation, the
// sizer review with reproduced prerequisites, and the distinct-task no-progress rule.
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { agent, cleanup, initProject, makeRepo, notes } from '../helpers/kit.mjs'

after(cleanup)

const FILES = {
  'src/feature.mjs': 'export const value = 1\n',
  'tests/keep.txt': 'x\n',
}

/** A worker that makes a tool call and then sits until the attempt's time runs out. */
const SLOW = `tool('read', { file_path: 'src/feature.mjs' })
await sleep(30000)`

/** A worker that gives up at once with a failing change. */
const QUICK_FAIL = `write('src/feature.mjs', 'export const value = 2\\n')`

/** Scripted planner/sizer: answers a sizing review with \`sizing\`, a split with \`split\`. */
const roles = ({ sizing = null, split = null }) => `const isSizing = prompt.includes('# Sizing review')
note(isSizing ? 'sizing' : 'split', prompt)
if (isSizing) { out('sizing', ${JSON.stringify(sizing)}) } else {
  write('test/part1.check.sh', 'test -f src/part1.txt\\n')
  write('test/part2.check.sh', 'test -f src/part2.txt\\n')
  out('plan', ${JSON.stringify(split)})
}`

const PARTS = {
  tasks: [
    { title: 'part one', goal: 'src/part1.txt exists', acceptance: ['src/part1.txt exists'], check: { cmd: 'sh test/part1.check.sh', timeoutSec: 30 }, contractFiles: ['test/part1.check.sh'], scope: ['src/**'], deps: [] },
    { title: 'part two', goal: 'src/part2.txt exists', acceptance: ['src/part2.txt exists'], check: { cmd: 'sh test/part2.check.sh', timeoutSec: 30 }, contractFiles: ['test/part2.check.sh'], scope: ['src/**'], deps: ['#0'] },
  ],
}

function project({ worker = QUICK_FAIL, planner = null, config = {}, files = {} } = {}) {
  const repo = makeRepo({ files: { ...FILES, ...files } })
  const runners = { w: agent(repo, 'w', worker) }
  if (planner !== null) runners.p = agent(repo, 'p', planner)
  initProject(repo, {
    config: {
      project: { protected: ['tests/**', 'test/**'] },
      roles: { worker: ['w'], planner: planner === null ? null : 'p', verifier: null },
      verification: { mode: 'off' },
      runners,
      ...config,
    },
  })
  return repo
}

const addTask = (repo, check = 'sh tests/check.sh', extra = []) => repo.run(['task', 'add', '--title', 'big feature', '--goal', 'the feature works', '--check', check, '--scope', 'src/**', '--unprotected', ...extra])

test('7.8 rule 4b: a check that cannot load a protected helper is rejected as check-broken-import', () => {
  const repo = project({
    files: {
      'tests/a.test.mjs': "import { helper } from './_util.mjs'\nhelper()\n",
      'tests/b.test.mjs': "import { value } from '../src/missing.mjs'\nif (value !== 2) process.exit(1)\n",
    },
  })
  let r = addTask(repo, 'node tests/a.test.mjs')
  assert.equal(repo.task('T0001').status, 'rejected', r.stderr)
  assert.equal(repo.task('T0001').statusReason, 'check-broken-import')
  assert.match(r.stdout + r.stderr, /tests\/_util\.mjs/)

  r = addTask(repo, 'node tests/b.test.mjs')
  assert.equal(repo.task('T0002').status, 'ready', `a missing module the worker may write is the task itself: ${r.stderr}`)
  const contract = repo.journal().filter((e) => e.type === 'task.contract' && e.taskId === 'T0002')[0]
  assert.ok(Number.isFinite(contract.checkMs), 'the check\'s duration is journaled for the budget')

  configure(repo, { sizing: { importCheck: false } })
  addTask(repo, 'node tests/a.test.mjs')
  assert.equal(repo.task('T0003').status, 'ready', 'sizing.importCheck false turns rule 4b off')
})

test('7.8 two capacity kills block the task for a split; the planner splits it and the task waits for the parts', () => {
  const repo = project({
    worker: SLOW,
    planner: roles({ split: PARTS }),
    config: { limits: { attemptSeconds: 2 }, sizing: { budget: { toolCalls: 40 } }, plan: { approval: 'contract-gate' } },
    files: { 'tests/check.sh': 'test -f src/feature.txt\n' },
  })
  addTask(repo)
  const r = repo.run(['tick'])
  assert.equal(r.code, 0, r.stderr)
  const ends = repo.journal().filter((e) => e.type === 'attempt.end' && e.taskId === 'T0001')
  assert.deepEqual(ends.map((e) => e.killReason), ['timeout', 'timeout'])

  const task = repo.task('T0001')
  assert.equal(task.status, 'ready', 'returned to ready by the split')
  assert.equal(task.statusReason, 'split')
  assert.deepEqual(task.deps, ['T0002', 'T0003'])
  assert.equal(task.failedInTier, 0, 'counters reset as by a human retry')
  assert.equal(repo.task('T0003').deps[0], 'T0002', 'the parts keep their order')
  const plan = repo.journal().find((e) => e.type === 'plan.result' && e.split === 'T0001')
  assert.deepEqual(plan.deps, ['T0002', 'T0003'])

  const splitPrompt = notes(repo, 'p', 'split').join('\n')
  assert.match(splitPrompt, /Task T0001 did not fit in one worker attempt/)
  assert.match(splitPrompt, /about 40 tool calls/, 'the planner hears the work budget')
  assert.match(splitPrompt, /test -f src\/feature\.txt|sh tests\/check\.sh/)

  const brief = notes(repo, 'w', 'prompts').map((line) => JSON.parse(line).prompt).join('\n')
  assert.match(brief, /## Budget/)
  assert.match(brief, /about 40 tool calls/)
})

test('7.8 without a planner the task is blocked with a task-too-large escalation; decide --retry returns it', () => {
  const repo = project({ worker: SLOW, config: { limits: { attemptSeconds: 2 } }, files: { 'tests/check.sh': 'test -f src/feature.txt\n' } })
  addTask(repo)
  repo.run(['tick'])
  const task = repo.task('T0001')
  assert.deepEqual([task.status, task.statusReason], ['blocked', 'needs-split'])
  const asked = repo.escalations().filter((e) => e.kind === 'task-too-large' && e.status === 'open')
  assert.equal(asked.length, 1)
  repo.run(['tick'])
  assert.equal(repo.escalations().filter((e) => e.kind === 'task-too-large').length, 1, 'asked once')
  const r = repo.run(['decide', asked[0].id, 'try once more', '--retry'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(repo.task('T0001').status, 'ready')
})

const PROBE = (path) => `test -f ${path} || { echo "RATCHET-VIOLATION: ${path} is missing"; exit 1; }`

test('7.8 sizer review: a reproduced missing prerequisite blocks the task before any attempt and feeds the split', () => {
  const repo = project({
    planner: roles({
      sizing: { verdict: 'missing-prerequisites', estimate: { toolCalls: 90 }, reason: 'needs the save store', prerequisites: [{ claim: 'src/save.mjs exists', evidence: [{ type: 'cmd', cmd: PROBE('src/save.mjs'), expect: 'fail' }] }] },
      split: PARTS,
    }),
    config: { sizing: { review: 'first-dispatch' }, plan: { approval: 'contract-gate' } },
    files: { 'tests/check.sh': 'test -f src/feature.txt\n' },
  })
  addTask(repo)
  const r = repo.run(['tick'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(repo.journal().filter((e) => e.type === 'attempt.start' && e.taskId === 'T0001').length, 0, 'no attempt was spent')
  const sized = repo.journal().find((e) => e.type === 'sizing.result' && e.taskId === 'T0001')
  assert.deepEqual([sized.verdict, sized.confirmed, sized.estimate], ['missing-prerequisites', ['src/save.mjs exists'], 90])
  assert.deepEqual(repo.task('T0001').deps, ['T0002', 'T0003'], 'split into prerequisite tasks')
  assert.match(notes(repo, 'p', 'split').join('\n'), /Missing prerequisites the supervisor confirmed[\s\S]*src\/save\.mjs exists/)
})

test('7.8 sizer review: an unreproduced prerequisite or "fits" lets the task run; one review per task', () => {
  const repo = project({
    planner: roles({ sizing: { verdict: 'missing-prerequisites', prerequisites: [{ claim: 'src/feature.mjs exists', evidence: [{ type: 'cmd', cmd: PROBE('src/feature.mjs'), expect: 'fail' }] }] } }),
    config: { sizing: { review: 'first-dispatch' }, tick: { maxAttempts: 1 } },
    files: { 'tests/check.sh': 'test -f src/feature.txt\n' },
  })
  addTask(repo)
  repo.run(['tick'])
  const sized = repo.journal().filter((e) => e.type === 'sizing.result')
  assert.equal(sized.length, 1)
  assert.deepEqual(sized[0].confirmed, [], 'the probe passed: the prerequisite exists')
  assert.equal(repo.journal().filter((e) => e.type === 'attempt.start' && e.taskId === 'T0001').length, 1, 'the task ran')
  repo.run(['tick'])
  assert.equal(repo.journal().filter((e) => e.type === 'sizing.result').length, 1, 'not reviewed again')
})

test('7.8 no-progress needs failures from progress.noProgressDistinctTasks tasks', () => {
  const repo = project({
    config: { progress: { noProgressFailedAttempts: 2, noProgressDistinctTasks: 2, onNoProgress: 'hold' }, attempts: { perTier: 5 }, tick: { maxAttempts: 2 } },
    files: { 'tests/check.sh': 'test -f src/feature.txt\n', 'tests/other.sh': 'test -f src/other.txt\n' },
  })
  addTask(repo)
  repo.run(['tick'])
  assert.equal(repo.json(['status']).holds.length, 0, 'two failures of one task: no hold')
  addTask(repo, 'sh tests/other.sh', ['--priority', '1'])
  repo.run(['tick'])
  assert.deepEqual(repo.json(['status']).holds.map((hold) => hold.kind), ['no-progress'], 'a second task failing sets it')
  repo.run(['resume'])
  assert.deepEqual(repo.json(['status']).holds, [], 'resume clears it from status at once')
})

function configure(repo, partial) {
  const file = `${repo.dir}/.ratchet/config.json`
  const fs = process.getBuiltinModule('node:fs')
  const current = JSON.parse(fs.readFileSync(file, 'utf8'))
  current.sizing = { ...current.sizing, ...partial.sizing }
  fs.writeFileSync(file, `${JSON.stringify(current, null, 2)}\n`)
  assert.equal(repo.run(['trust']).code, 0)
}
