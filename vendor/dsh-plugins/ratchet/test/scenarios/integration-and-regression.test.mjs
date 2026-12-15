/**
 * Acceptance tests for integration (DESIGN.md 7.5), isolation of the user's repository (2), the regression
 * formats (4), the baseline (6.1 step 7), the flaky re-run (7.2 step 7), the metric gate (7.3), `ratchet sync`
 * and housekeeping (6.1 step 5, 9.3, 11).
 *
 * Written from docs/DESIGN.md alone. Every test drives ratchet through its CLI and asserts on what the
 * specification makes observable: the ledger, the journal, evidence files, state.json, git refs and exit codes.
 */
import assert from 'node:assert/strict'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { after, test } from 'node:test'
import { agent, cleanup, counter, initProject, makeRepo, notes, tmp } from '../helpers/kit.mjs'

after(() => cleanup())

// ---------------------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------------------

/** Quote one word for the configured shell (`/bin/sh -c`). */
const shq = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`

/** The node binary running the tests, so configured commands do not depend on PATH. */
const NODE = shq(process.execPath)

/** check/has.mjs: the check every task here uses. Exit 0 when the file exists (and contains the text), else 1. */
const HAS = `// usage: node check/has.mjs <file> [text]
import fs from 'node:fs'
const [file, text] = process.argv.slice(2)
let content = null
try { content = fs.readFileSync(file, 'utf8') } catch {}
if (content === null) {
  console.log('missing: ' + file)
  process.exitCode = 1
} else if (text !== undefined && !content.includes(text)) {
  console.log('wrong content in ' + file)
  process.exitCode = 1
} else {
  console.log('ok: ' + file)
}
`

/** A check command that fails until `file` exists (and contains `text`). */
const has = (file, text) => `${NODE} check/has.mjs ${file}${text === undefined ? '' : ` ${text}`}`

/**
 * tools/suite.mjs: a stand-in test runner. It prints the lines of suite.txt (a file the worker may change,
 * like tests living outside the protected set); a line "exit N" sets the exit status instead of being printed.
 */
const SUITE = `import fs from 'node:fs'
let code = 0
let text = ''
try { text = fs.readFileSync('suite.txt', 'utf8') } catch {}
for (const line of text.split('\\n')) {
  const m = /^exit (\\d+)$/.exec(line)
  if (m) code = Number(m[1])
  else if (line !== '') console.log(line)
}
process.exitCode = code
`

/**
 * tools/flaky.mjs <counterFile>: a regression command that passes on a tree without the feature and, on a
 * tree with it, fails the first time it runs and passes every time after. The counter lives outside the
 * repository so it survives across scratch repositories.
 */
const FLAKY = `import fs from 'node:fs'
const file = process.argv[2]
if (!fs.existsSync('src/feature.txt')) {
  console.log('ok (no feature in this tree)')
} else {
  let runs = 0
  try { runs = Number(fs.readFileSync(file, 'utf8')) } catch {}
  fs.writeFileSync(file, String(runs + 1))
  if (runs === 0) {
    console.log('transient failure')
    process.exitCode = 1
  } else {
    console.log('ok')
  }
}
`

/**
 * bench/metric.mjs <stateDir> <mode> <seed>: a scripted metric (direction "max").
 *
 * The value depends on which tree is measured (src/algo.txt: v1 = base, v2 = candidate) and on how many times
 * that tree has been measured since the worker ran, never on the order of the two runs inside a pair, so the
 * paired differences are the same whatever order the supervisor's coin picks. Measurements taken before the
 * worker ran (admission) print a constant and are not counted.
 *
 *   noise     base and candidate both print 100 + 5 * u, u uniform in [-1, 1): no real difference
 *   better    base prints 100 + u, candidate 110 + u: a real improvement
 *   infinite  base prints 100 + u, candidate prints "Infinity"
 *   nan       every run prints "NaN"
 */
const METRIC = `import fs from 'node:fs'
import path from 'node:path'
const [dir, mode, seedText] = process.argv.slice(2)
const seed = Number(seedText)
const kind = fs.readFileSync('src/algo.txt', 'utf8').trim() === 'v2' ? 'candidate' : 'base'
const armed = fs.existsSync(path.join(dir, 'armed'))
let i = 0
if (armed) {
  const file = path.join(dir, kind)
  try { i = Number(fs.readFileSync(file, 'utf8')) } catch {}
  fs.writeFileSync(file, String(i + 1))
}
function noise(stream) {
  let a = (Math.imul(seed, 1000003) + Math.imul(stream, 7919) + Math.imul(i, 104729)) >>> 0
  a = (a + 0x6d2b79f5) >>> 0
  let t = Math.imul(a ^ (a >>> 15), 1 | a)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1
}
const stream = kind === 'base' ? 1 : 2
let value = '100.000000'
if (mode === 'nan') value = 'NaN'
else if (!armed) value = '100.000000'
else if (mode === 'noise') value = (100 + 5 * noise(stream)).toFixed(6)
else if (mode === 'better') value = ((kind === 'base' ? 100 : 110) + noise(stream)).toFixed(6)
else if (mode === 'infinite') value = kind === 'base' ? (100 + noise(stream)).toFixed(6) : 'Infinity'
console.log('measuring ' + kind + ', run ' + i)
console.log(value)
console.log('')
`

// ---------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------

function deepMerge(base, extra) {
  if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) return extra
  const out = base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {}
  for (const [k, v] of Object.entries(extra)) out[k] = deepMerge(out[k], v)
  return out
}

/**
 * A fresh project for one test: makeRepo, the fake agents, initProject. `agents` maps runner names (the
 * worker tier ladder, in order) to agent bodies; `agents` and `config` may each be a function of the
 * repository (for paths under repo.aux). `check/**` is protected unless `config` says otherwise.
 */
function project({ files = {}, agents, config = {} }) {
  const repo = makeRepo({ files: { 'README.md': '# example\n', 'check/has.mjs': HAS, ...files } })
  const bodies = typeof agents === 'function' ? agents(repo) : agents
  const extra = typeof config === 'function' ? config(repo) : config
  const runners = {}
  for (const [name, body] of Object.entries(bodies)) runners[name] = agent(repo, name, body)
  initProject(repo, {
    config: deepMerge({ project: { protected: ['check/**'] }, roles: { worker: Object.keys(bodies) }, runners }, extra),
  })
  return repo
}

const shown = (r) => `exit ${r.code}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`

/** Run a CLI command and require an exit code. */
function run(repo, args, expected = 0) {
  const r = repo.run(args)
  assert.equal(r.code, expected, `ratchet ${args.join(' ')}: expected exit ${expected}, got ${shown(r)}`)
  return r
}

/** One supervisor cycle with the expected exit code (0: ran, idle or held). */
const tick = (repo, expected = 0) => run(repo, ['tick'], expected)

const summary = (repo) => JSON.stringify(repo.tasks().map((t) => [t.id, t.status, t.attempts.map((a) => a.outcome)]))

/** Tick until `done()` holds, at most `max` times; `each` runs after every tick. */
function tickUntil(repo, done, { max = 6, each } = {}) {
  for (let i = 0; i < max && !done(); i++) {
    tick(repo)
    if (each) each()
  }
  assert.ok(done(), `not reached after ${max} ticks; tasks: ${summary(repo)}`)
}

const allAccepted = (repo, ...ids) => () => ids.every((id) => repo.task(id).status === 'accepted')

/** `ratchet task add` for a human task that must be admitted and ready. */
function addTask(repo, id, check, { scope = [], deps = [], priority } = {}) {
  const args = ['task', 'add', '--id', id, '--title', `task ${id}`, '--goal', `make the check of ${id} pass`, '--check', check]
  for (const glob of scope) args.push('--scope', glob)
  for (const dep of deps) args.push('--dep', dep)
  if (priority !== undefined) args.push('--priority', String(priority))
  run(repo, args, 0)
  assert.equal(repo.task(id).status, 'ready', `task ${id} should be admitted and ready`)
}

const events = (repo, type, taskId) =>
  repo.journal().filter((e) => e.type === type && (taskId === undefined || e.taskId === taskId))
const state = (repo) => repo.readState('state.json')
const holdKinds = (repo) => state(repo).holds.map((h) => h.kind)
const openEscalations = (repo, kind) =>
  repo.escalations().filter((e) => e.status === 'open' && (kind === undefined || e.kind === kind))
const isAncestor = (repo, a, b) => repo.tryGit('merge-base', '--is-ancestor', a, b).code === 0
const treeOf = (repo, commit) => repo.git('rev-parse', `${commit}^{tree}`)
const parentOf = (repo, commit) => repo.git('rev-parse', `${commit}^`)
const receipt = (repo, id, attempt, name = 'gate.json') => repo.readState('evidence', id, String(attempt), name)
const hasEvidence = (repo, id, attempt, name) => existsSync(repo.state('evidence', id, String(attempt), name))

/**
 * The section 7.5 invariant, which MUST hold after every tick: for every accepted or merged task,
 * accepted.commit is an ancestor of the integration tip, and the receipt named by accepted.receipt has
 * result "pass" and the tree of accepted.commit.
 */
function assertInvariant(repo) {
  const tip = repo.rev('ratchet/integration')
  for (const t of repo.tasks()) {
    if (t.status !== 'accepted' && t.status !== 'merged') continue
    assert.ok(t.accepted && t.accepted.commit, `${t.id}: ${t.status} without an accepted record`)
    assert.ok(isAncestor(repo, t.accepted.commit, tip), `${t.id}: accepted.commit is not an ancestor of the integration tip`)
    assert.ok(existsSync(repo.state(...t.accepted.receipt.split('/'))), `${t.id}: receipt ${t.accepted.receipt} is missing`)
    const r = repo.readState(...t.accepted.receipt.split('/'))
    assert.equal(r.result, 'pass', `${t.id}: the receipt named by accepted.receipt does not pass`)
    assert.equal(r.tree, treeOf(repo, t.accepted.commit), `${t.id}: the receipt is for another tree than accepted.commit`)
    assert.equal(t.accepted.tree, r.tree, `${t.id}: accepted.tree differs from the receipt`)
  }
}

/** Every ref of the project outside ratchet's own branch namespace, as "refname sha" lines. */
const userRefs = (repo) =>
  repo.git('for-each-ref', '--format=%(refname) %(objectname)').split('\n')
    .filter((line) => line !== '' && !line.startsWith('refs/heads/ratchet/'))

/** The user's working tree (everything except .git and the state directory): path -> content. */
function workingFiles(root) {
  const out = {}
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      if (dir === root && (name === '.git' || name === '.ratchet')) continue
      const p = join(dir, name)
      const st = lstatSync(p)
      if (st.isDirectory()) walk(p)
      else out[relative(root, p)] = st.isSymbolicLink() ? `symlink:${readlinkSync(p)}` : readFileSync(p, 'utf8')
    }
  }
  walk(root)
  return out
}

// ---------------------------------------------------------------------------------------------------------
// 7.5 Integration
// ---------------------------------------------------------------------------------------------------------

test('7.5 integrate: accepted work advances ratchet/integration and creates ratchet/task/<id>', () => {
  const repo = project({ agents: { w: `write('src/feature.txt', 'done')` } })
  const base = repo.rev('ratchet/integration')
  assert.equal(base, repo.rev('main'), 'init creates the integration branch at the tip of mainBranch')
  addTask(repo, 'feat', has('src/feature.txt'))

  tick(repo)

  const t = repo.task('feat')
  assert.equal(t.status, 'accepted')
  assert.deepEqual(t.attempts.map((a) => a.outcome), ['accepted'])
  assert.equal(t.attempts[0].base, base)

  // X == B: the integration branch is advanced to the candidate, which the supervisor built on the base.
  const tip = repo.rev('ratchet/integration')
  assert.notEqual(tip, base, 'the integration branch did not move')
  assert.equal(t.accepted.commit, tip)
  assert.equal(parentOf(repo, tip), base)
  assert.equal(t.accepted.tree, treeOf(repo, tip))
  assert.equal(t.accepted.base, base)
  assert.equal(repo.show('ratchet/integration', 'src/feature.txt'), 'done')

  // ratchet/task/<id> is created at the accepted commit; the candidate branch of the attempt is gone.
  assert.equal(repo.rev('ratchet/task/feat'), tip)
  assert.equal(repo.rev('ratchet/wip/feat-a1'), null, 'the wip branch is deleted after the attempt')

  // The supervisor's own record of the tip follows, and the in-flight marker is cleared.
  const s = state(repo)
  assert.equal(s.integration, tip)
  assert.equal(s.integrating, null)
  assert.equal(s.lastAcceptTick, s.tick)
  const status = repo.status()
  assert.equal(status.integration, tip)
  assert.deepEqual(status.tasks.accepted, ['feat'])

  const integrated = events(repo, 'integrate.result', 'feat')
  assert.equal(integrated.length, 1)
  assert.equal(integrated[0].attempt, 1)
  assert.equal(integrated[0].from, base)
  assert.equal(integrated[0].to, tip)
  assert.ok('replayed' in integrated[0], 'integrate.result carries the field replayed')
  assert.ok(!integrated[0].replayed, 'a direct advance is not a replay')
  assert.ok(events(repo, 'task.status', 'feat').some((e) => e.to === 'accepted'))

  // The user's branch is not where accepted work goes.
  assert.equal(repo.rev('main'), base)
  assert.equal(repo.show('main', 'src/feature.txt'), null)
})

test('7.5 invariant: after every tick each accepted commit is an ancestor of integration and its receipt passes for that tree', () => {
  const repo = project({
    agents: {
      w: `
        if (TASK_ID === 'one' && ATTEMPT === 1) write('src/one.txt', 'wrong')
        else write('src/' + TASK_ID + '.txt', 'right')
      `,
    },
  })
  addTask(repo, 'one', has('src/one.txt', 'right'), { priority: 10 })
  addTask(repo, 'two', has('src/two.txt', 'right'), { priority: 20 })

  tickUntil(repo, allAccepted(repo, 'one', 'two'), { each: () => assertInvariant(repo) })

  const one = repo.task('one')
  const two = repo.task('two')
  assert.deepEqual(one.attempts.map((a) => a.outcome), ['gate-fail', 'accepted'])
  assert.deepEqual(two.attempts.map((a) => a.outcome), ['accepted'])

  // The receipt named is the one of the attempt that was accepted, and it is bound to that commit's tree.
  assert.equal(one.accepted.receipt, 'evidence/one/2/gate.json')
  assert.equal(two.accepted.receipt, 'evidence/two/1/gate.json')
  const failed = receipt(repo, 'one', 1)
  assert.equal(failed.result, 'gate-fail')
  assert.equal(failed.check.state, 'fail')
  assert.notEqual(failed.tree, one.accepted.tree, 'the failed attempt had a different tree')
  const passed = receipt(repo, 'one', 2)
  assert.equal(passed.result, 'pass')
  assert.equal(passed.check.state, 'pass')
  assert.equal(passed.tree, treeOf(repo, one.accepted.commit))

  // Earlier accepted work stays below the tip as later work lands on it.
  assert.equal(repo.rev('ratchet/integration'), two.accepted.commit)
  assert.notEqual(one.accepted.commit, two.accepted.commit)
  assert.ok(isAncestor(repo, one.accepted.commit, two.accepted.commit))
  assert.equal(repo.rev('ratchet/task/one'), one.accepted.commit)
  assert.equal(repo.rev('ratchet/task/two'), two.accepted.commit)
})

test('7.5 ref check: moving the integration ref outside ratchet makes the next tick HALT, never a new base', () => {
  const repo = project({ agents: { w: `bump(); write('src/feature.txt', 'done')` } })
  addTask(repo, 'feat', has('src/feature.txt'))
  const original = repo.rev('ratchet/integration')

  // Someone other than the supervisor moves the branch.
  repo.write('notes.txt', 'human work\n')
  const elsewhere = repo.commit('human commit on main')
  repo.git('update-ref', 'refs/heads/ratchet/integration', elsewhere)

  tick(repo, 2)

  assert.ok(repo.exists('.ratchet/HALT'), 'the HALT sentinel was not created')
  const violations = events(repo, 'integrity.violation')
  assert.ok(violations.length >= 1, 'integrity.violation was not journaled')
  assert.ok('paths' in violations[0])
  assert.ok(openEscalations(repo, 'integrity').length >= 1, 'no integrity escalation was opened')

  // The moved ref is not adopted as a base: nothing ran on it and the supervisor's record is unchanged.
  assert.equal(events(repo, 'attempt.start').length, 0)
  assert.equal(counter(repo, 'w'), 0, 'the worker ran on a base the supervisor did not write')
  const t = repo.task('feat')
  assert.equal(t.status, 'ready')
  assert.equal(t.attempts.length, 0)
  assert.equal(state(repo).integration, original)

  // Halted stays halted: the next tick is skipped with exit 2.
  tick(repo, 2)
  assert.ok(events(repo, 'tick.skipped').some((e) => e.reason === 'halt'))
  assert.equal(counter(repo, 'w'), 0)
})

test('7.5 ref check: a ratchet/task ref that differs from accepted.commit is an integrity violation', () => {
  const repo = project({ agents: { w: `write('src/feature.txt', 'done')` } })
  addTask(repo, 'feat', has('src/feature.txt'))
  tick(repo)
  assert.equal(repo.task('feat').status, 'accepted')
  const tip = repo.rev('ratchet/integration')

  repo.git('update-ref', 'refs/heads/ratchet/task/feat', repo.rev('main'))

  tick(repo, 2)
  assert.ok(repo.exists('.ratchet/HALT'), 'the HALT sentinel was not created')
  assert.ok(events(repo, 'integrity.violation').length >= 1)
  assert.ok(openEscalations(repo, 'integrity').length >= 1)
  assert.equal(repo.rev('ratchet/integration'), tip)
})

test('7.5 checked-out branch: integration checked out before the tick gives the hold integration-checked-out and no attempt starts', () => {
  const repo = project({ agents: { w: `bump(); write('src/feature.txt', 'done')` } })
  addTask(repo, 'feat', has('src/feature.txt'))
  const base = repo.rev('ratchet/integration')
  const wt = join(tmp('ratchet-worktree-'), 'integration')
  repo.git('worktree', 'add', wt, 'ratchet/integration')

  tick(repo) // held: exit 0
  tick(repo)

  assert.ok(holdKinds(repo).includes('integration-checked-out'))
  assert.ok(events(repo, 'hold').some((e) => e.kind === 'integration-checked-out'))
  assert.equal(events(repo, 'attempt.start').length, 0, 'a hold stops new attempts')
  assert.equal(counter(repo, 'w'), 0)
  assert.equal(repo.task('feat').status, 'ready')
  assert.equal(repo.rev('ratchet/integration'), base)

  // Clears when no worktree has it checked out; then the task runs and is accepted.
  repo.git('worktree', 'remove', '--force', wt)
  tickUntil(repo, allAccepted(repo, 'feat'), { max: 3 })
  assert.ok(events(repo, 'hold.cleared').some((e) => e.kind === 'integration-checked-out'))
  assert.ok(!holdKinds(repo).includes('integration-checked-out'))
  assertInvariant(repo)
})

/**
 * A project whose worker, while it runs, checks ratchet/integration out in a linked worktree of the project.
 * The worker stands in for the human here: it is the only way to make the checkout happen between dispatch
 * and integration. Returns after the first tick.
 */
function checkedOutDuringRun() {
  const wt = join(tmp('ratchet-worktree-'), 'integration')
  const repo = project({
    agents: (r) => ({
      w: `
        const { spawnSync } = await import('node:child_process')
        if (bump() === 1) {
          const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
          const res = spawnSync('git', ['-C', ${JSON.stringify(r.dir)}, 'worktree', 'add', ${JSON.stringify(wt)}, 'ratchet/integration'],
            { env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }, encoding: 'utf8' })
          note('checkout', String(res.status))
        }
        write('src/feature.txt', 'done')
      `,
    }),
  })
  addTask(repo, 'feat', has('src/feature.txt'))
  const base = repo.rev('ratchet/integration')
  tick(repo)
  assert.deepEqual(notes(repo, 'w', 'checkout'), ['0'], 'test setup: the checkout during the run did not happen')
  assert.ok(repo.git('worktree', 'list', '--porcelain').includes('branch refs/heads/ratchet/integration'))
  return { repo, wt, base }
}

test('7.5 checked-out branch: checked out while the worker runs, the branch is not advanced and the candidate stays gated', () => {
  const { repo, wt, base } = checkedOutDuringRun()

  const t = repo.task('feat')
  assert.equal(t.status, 'gated')
  assert.equal(t.accepted, null)
  assert.ok(holdKinds(repo).includes('integration-checked-out'))
  assert.ok(events(repo, 'hold').some((e) => e.kind === 'integration-checked-out'))

  // The deterministic gate passed; only the advance was withheld.
  assert.ok(events(repo, 'gate.result', 'feat').some((e) => e.result === 'pass'))
  assert.equal(events(repo, 'integrate.result').length, 0)
  assert.equal(repo.rev('ratchet/integration'), base)
  assert.equal(state(repo).integration, base)
  assert.equal(repo.rev('ratchet/task/feat'), null)

  // The candidate is kept while the task is gated.
  assert.notEqual(repo.rev('ratchet/wip/feat-a1'), null, 'the wip branch must be kept while the task is gated')
  assert.equal(repo.show('ratchet/wip/feat-a1', 'src/feature.txt'), 'done')

  // The worktree that has the branch checked out is left consistent.
  assert.equal(repo.git('-C', wt, 'rev-parse', 'HEAD'), base)
  assert.equal(repo.git('-C', wt, 'status', '--porcelain'), '')

  // Still checked out on the next tick: still gated, nothing advanced, no new attempt.
  tick(repo)
  assert.equal(repo.task('feat').status, 'gated')
  assert.equal(repo.rev('ratchet/integration'), base)
  assert.equal(counter(repo, 'w'), 1)
  assert.ok(holdKinds(repo).includes('integration-checked-out'))
})

test('7.5 checked-out branch: once no worktree has it checked out the hold clears and the gated candidate is integrated without a new worker run', () => {
  const { repo, wt, base } = checkedOutDuringRun()
  assert.equal(repo.task('feat').status, 'gated')

  repo.git('worktree', 'remove', '--force', wt)
  tickUntil(repo, allAccepted(repo, 'feat'), { max: 3 })

  const t = repo.task('feat')
  assert.equal(counter(repo, 'w'), 1, 'the worker must not run again for a candidate that was already gated')
  assert.equal(t.attempts.length, 1)
  assert.equal(t.attempts[0].outcome, 'accepted')
  assert.equal(repo.rev('ratchet/integration'), t.accepted.commit)
  assert.notEqual(t.accepted.commit, base)
  assert.equal(repo.show('ratchet/integration', 'src/feature.txt'), 'done')
  assert.equal(repo.rev('ratchet/task/feat'), t.accepted.commit)
  assert.ok(events(repo, 'hold.cleared').some((e) => e.kind === 'integration-checked-out'))
  assert.ok(!holdKinds(repo).includes('integration-checked-out'))
  assertInvariant(repo)
})

test('7.5 parallel: two tasks with disjoint scopes run from the same tip in one tick; the second is replayed and re-gated before acceptance', () => {
  const repo = project({
    agents: { w: `write('src/' + TASK_ID + '/out.txt', 'made by ' + TASK_ID)` },
    config: { parallel: { max: 2 } },
  })
  const base = repo.rev('ratchet/integration')
  addTask(repo, 'left', has('src/left/out.txt'), { scope: ['src/left/**'], priority: 10 })
  addTask(repo, 'right', has('src/right/out.txt'), { scope: ['src/right/**'], priority: 20 })

  tick(repo)

  assert.equal(state(repo).tick, 1)
  const left = repo.task('left')
  const right = repo.task('right')
  assert.equal(left.status, 'accepted', summary(repo))
  assert.equal(right.status, 'accepted', summary(repo))
  assert.deepEqual(left.attempts.map((a) => a.outcome), ['accepted'])
  assert.deepEqual(right.attempts.map((a) => a.outcome), ['accepted'])

  // One batch: both attempts were built on the same integration tip.
  assert.equal(left.attempts[0].base, base)
  assert.equal(right.attempts[0].base, base)
  for (const id of ['left', 'right']) {
    const started = events(repo, 'attempt.start', id)
    assert.equal(started.length, 1)
    assert.equal(started[0].base, base)
  }

  // Integrated one at a time: the first directly, the second replayed onto the new tip.
  const integrated = events(repo, 'integrate.result')
  assert.equal(integrated.length, 2)
  const [first, second] = integrated
  assert.notEqual(first.taskId, second.taskId)
  const a = repo.task(first.taskId)
  const b = repo.task(second.taskId)
  assert.equal(first.from, base)
  assert.equal(first.to, a.accepted.commit)
  assert.ok(!first.replayed)
  assert.equal(second.from, first.to)
  assert.equal(second.to, b.accepted.commit)
  assert.ok(second.replayed, 'the second integration of the batch must be a replay')
  assert.equal(parentOf(repo, b.accepted.commit), a.accepted.commit, 'the replayed change is one commit on the new tip')
  assert.equal(repo.rev('ratchet/integration'), b.accepted.commit)

  // The replayed candidate was gated again on the new tip, and that receipt is the one accepted names.
  assert.ok(hasEvidence(repo, b.id, 1, 'gate-replay.json'), 'gate-replay.json is missing')
  assert.equal(b.accepted.receipt, `evidence/${b.id}/1/gate-replay.json`)
  const replay = receipt(repo, b.id, 1, 'gate-replay.json')
  assert.equal(replay.result, 'pass')
  assert.equal(replay.check.state, 'pass')
  assert.equal(replay.tree, treeOf(repo, b.accepted.commit))
  const original = receipt(repo, b.id, 1)
  assert.equal(original.result, 'pass')
  assert.notEqual(original.tree, replay.tree, 'the replayed candidate has a different tree than the original one')
  assert.ok(Date.parse(replay.endedAt) <= Date.parse(b.accepted.at), 'the re-gate must finish before acceptance')

  // The first one needed no replay.
  assert.ok(!hasEvidence(repo, a.id, 1, 'gate-replay.json'))
  assert.equal(a.accepted.receipt, `evidence/${a.id}/1/gate.json`)

  // Both changes are on the integration branch.
  assert.equal(repo.show('ratchet/integration', 'src/left/out.txt'), 'made by left')
  assert.equal(repo.show('ratchet/integration', 'src/right/out.txt'), 'made by right')
  assert.equal(repo.rev('ratchet/task/left'), left.accepted.commit)
  assert.equal(repo.rev('ratchet/task/right'), right.accepted.commit)
  assertInvariant(repo)
})

test('7.5 parallel: two changes that each pass alone but fail together give integration-conflict for the second, which is retried', () => {
  // Each task sets its own mode file; either check fails when both modes are "fast". A worker picks "fast"
  // unless it can see that the other side already did.
  const PAIR = `// usage: node check/pair.mjs <mine> <other>
import fs from 'node:fs'
const read = (f) => { try { return fs.readFileSync(f, 'utf8').trim() } catch { return '' } }
const [mine, other] = process.argv.slice(2).map(read)
if (mine === '') { console.log('mode not set'); process.exitCode = 1 }
else if (mine === 'fast' && other === 'fast') { console.log('both sides are fast'); process.exitCode = 1 }
else console.log('ok')
`
  const repo = project({
    files: { 'check/pair.mjs': PAIR },
    agents: {
      w: `
        const other = TASK_ID === 'east' ? 'west' : 'east'
        let theirs = ''
        try { theirs = fs.readFileSync('src/' + other + '/mode.txt', 'utf8').trim() } catch {}
        write('src/' + TASK_ID + '/mode.txt', theirs === 'fast' ? 'safe' : 'fast')
      `,
    },
    config: { parallel: { max: 2 }, tick: { maxAttempts: 2 } },
  })
  const base = repo.rev('ratchet/integration')
  addTask(repo, 'east', `${NODE} check/pair.mjs src/east/mode.txt src/west/mode.txt`, { scope: ['src/east/**'], priority: 10 })
  addTask(repo, 'west', `${NODE} check/pair.mjs src/west/mode.txt src/east/mode.txt`, { scope: ['src/west/**'], priority: 20 })

  tick(repo) // the batch: both attempts, from the same tip

  const integrated = events(repo, 'integrate.result')
  assert.equal(integrated.length, 1, `exactly one of the two may be integrated; tasks: ${summary(repo)}`)
  const winner = repo.task(integrated[0].taskId)
  const loserId = winner.id === 'east' ? 'west' : 'east'
  let loser = repo.task(loserId)
  assert.equal(winner.status, 'accepted')
  assert.equal(winner.attempts[0].base, base)
  assert.equal(loser.attempts.length, 1)
  assert.equal(loser.attempts[0].base, base)

  // Alone the second change passed its gate; replayed onto the first it does not.
  assert.equal(receipt(repo, loserId, 1).result, 'pass')
  assert.equal(loser.attempts[0].outcome, 'integration-conflict')
  assert.ok(events(repo, 'attempt.end', loserId).some((e) => e.outcome === 'integration-conflict'))
  assert.ok(hasEvidence(repo, loserId, 1, 'gate-replay.json'), 'the replayed candidate was not gated on the new tip')
  const replay = receipt(repo, loserId, 1, 'gate-replay.json')
  assert.notEqual(replay.result, 'pass')
  assert.equal(replay.check.state, 'fail')

  // Nothing of it was integrated; it goes back to ready with one rebase retry used and no failed attempt.
  assert.equal(loser.status, 'ready')
  assert.equal(loser.accepted, null)
  assert.equal(loser.rebaseRetries, 1)
  assert.equal(loser.failedInTier, 0)
  assert.ok(typeof loser.attempts[0].feedback === 'string' && loser.attempts[0].feedback.length > 0, 'the next brief needs feedback')
  assert.equal(repo.rev(`ratchet/task/${loserId}`), null)
  assert.equal(repo.rev('ratchet/integration'), winner.accepted.commit)
  assert.equal(repo.show('ratchet/integration', `src/${loserId}/mode.txt`), null)
  assertInvariant(repo)

  // Retried from the new tip, where the worker can see the other change.
  tickUntil(repo, allAccepted(repo, loserId), { max: 3 })
  loser = repo.task(loserId)
  assert.deepEqual(loser.attempts.map((a) => a.outcome), ['integration-conflict', 'accepted'])
  assert.equal(loser.attempts[1].base, winner.accepted.commit)
  assert.equal(repo.show('ratchet/integration', `src/${winner.id}/mode.txt`), 'fast')
  assert.equal(repo.show('ratchet/integration', `src/${loserId}/mode.txt`), 'safe')
  assert.equal(repo.rev('ratchet/integration'), loser.accepted.commit)
  assertInvariant(repo)
})

// ---------------------------------------------------------------------------------------------------------
// 6.2 Batches (as observed through integration)
// ---------------------------------------------------------------------------------------------------------

const NEVER_BATCHED = [
  {
    name: 'tasks whose scopes overlap are never batched',
    first: { id: 'wide', file: 'src/wide.txt', scope: ['src/**'], priority: 10 },
    second: { id: 'narrow', file: 'src/sub/narrow.txt', scope: ['src/sub/**'], priority: 20 },
  },
  {
    name: 'a task is never batched with a task it depends on',
    first: { id: 'up', file: 'src/up/out.txt', scope: ['src/up/**'], priority: 10 },
    // the lower priority number would put it first if it were eligible
    second: { id: 'down', file: 'src/down/out.txt', scope: ['src/down/**'], priority: 5, deps: ['up'] },
  },
  {
    name: 'a task without a scope is never batched',
    first: { id: 'scoped', file: 'src/a/out.txt', scope: ['src/a/**'], priority: 10 },
    second: { id: 'open', file: 'src/b/out.txt', scope: [], priority: 20 },
  },
]

for (const c of NEVER_BATCHED) {
  test(`6.2 batch: with parallel.max 2, ${c.name}`, () => {
    const files = { [c.first.id]: c.first.file, [c.second.id]: c.second.file }
    const repo = project({
      agents: { w: `write(${JSON.stringify(files)}[TASK_ID], 'made by ' + TASK_ID)` },
      config: { parallel: { max: 2 } },
    })
    const base = repo.rev('ratchet/integration')
    for (const t of [c.first, c.second]) addTask(repo, t.id, has(t.file), { scope: t.scope, deps: t.deps, priority: t.priority })

    tickUntil(repo, allAccepted(repo, c.first.id, c.second.id))

    const first = repo.task(c.first.id)
    const second = repo.task(c.second.id)
    assert.deepEqual(first.attempts.map((a) => a.outcome), ['accepted'])
    assert.deepEqual(second.attempts.map((a) => a.outcome), ['accepted'])

    // The second ran alone, on the tip the first one produced: it did not share the first one's base.
    assert.equal(first.attempts[0].base, base)
    assert.equal(second.attempts[0].base, first.accepted.commit)
    const journal = repo.journal()
    const firstIntegrated = journal.findIndex((e) => e.type === 'integrate.result' && e.taskId === c.first.id)
    const secondStarted = journal.findIndex((e) => e.type === 'attempt.start' && e.taskId === c.second.id)
    assert.ok(firstIntegrated >= 0 && secondStarted >= 0)
    assert.ok(firstIntegrated < secondStarted, 'the second attempt started before the first was integrated')

    // So neither needed a replay.
    assert.ok(events(repo, 'integrate.result').every((e) => !e.replayed))
    assert.ok(!hasEvidence(repo, c.first.id, 1, 'gate-replay.json'))
    assert.ok(!hasEvidence(repo, c.second.id, 1, 'gate-replay.json'))
    assert.equal(parentOf(repo, second.accepted.commit), first.accepted.commit)
    assertInvariant(repo)
  })
}

// ---------------------------------------------------------------------------------------------------------
// 2 The user's repository is not ratchet's to change
// ---------------------------------------------------------------------------------------------------------

test("2 isolation: a full run leaves the user's branches, HEAD, working tree, index, stash, worktrees and remotes exactly as they were", () => {
  const repo = makeRepo({
    files: { 'README.md': '# example\n', 'check/has.mjs': HAS, 'src/app.txt': 'v1\n', 'docs/guide.md': 'guide\n' },
  })
  // What a user's repository looks like mid-work: other branches, a tag, a remote with tracking refs, a stash
  // entry, staged and unstaged edits, and an untracked draft at the very path the worker is going to create.
  repo.git('branch', 'feature/login')
  repo.git('tag', 'v0.1.0')
  const origin = join(tmp('ratchet-origin-'), 'origin.git')
  repo.git('init', '-q', '--bare', origin)
  repo.git('remote', 'add', 'origin', origin)
  repo.git('push', '-q', 'origin', 'main', 'feature/login')
  repo.write('src/app.txt', 'stashed edit\n')
  repo.git('stash', 'push', '-q', '-m', 'user stash')
  repo.write('src/app.txt', 'unstaged edit\n')
  repo.write('docs/guide.md', 'staged edit\n')
  repo.git('add', 'docs/guide.md')
  repo.write('src/feature.txt', 'user draft, never committed\n')

  const view = () => ({
    head: repo.git('symbolic-ref', 'HEAD'),
    refs: userRefs(repo),
    stash: repo.git('stash', 'list', '--format=%H %gs'),
    index: repo.git('ls-files', '--stage'),
    status: repo.git('status', '--porcelain=v1', '--untracked-files=all'),
    remotes: repo.git('remote', '-v'),
    remoteRefs: repo.git('ls-remote', 'origin'),
    worktrees: repo.git('worktree', 'list', '--porcelain'),
    config: repo.git('config', '--local', '--list'),
    files: workingFiles(repo.dir),
  })
  const before = view()
  assert.ok(before.refs.some((l) => l.startsWith('refs/stash ')), 'test setup: no stash entry')
  assert.ok(before.refs.some((l) => l.startsWith('refs/remotes/origin/main ')), 'test setup: no remote-tracking ref')

  // The full run: init, a task, a failed attempt, an accepted one, review, reports and the sweep.
  const worker = agent(repo, 'w', `write('src/feature.txt', ATTEMPT === 1 ? 'wrong' : 'done')`)
  initProject(repo, { config: { project: { protected: ['check/**'] }, roles: { worker: ['w'] }, runners: { w: worker } } })
  addTask(repo, 'feat', has('src/feature.txt', 'done'))
  tickUntil(repo, allAccepted(repo, 'feat'))
  assert.deepEqual(repo.task('feat').attempts.map((a) => a.outcome), ['gate-fail', 'accepted'])
  run(repo, ['review', 'ack', 'feat'])
  run(repo, ['gc'])
  tick(repo)
  for (const report of ['status', 'metrics', 'digest', 'doctor']) repo.run([report])

  // ratchet did its work on its own branches ...
  assert.equal(repo.task('feat').status, 'merged')
  assert.equal(repo.show('ratchet/integration', 'src/feature.txt'), 'done')

  // ... and everything that belongs to the user is byte-for-byte what it was before `ratchet init`.
  const afterRun = view()
  for (const key of Object.keys(before)) assert.deepEqual(afterRun[key], before[key], `the user's ${key} changed`)
})

test('2 scratch repositories: git commands a worker runs in its directory cannot change any ref of the project', () => {
  const repo = makeRepo({ files: { 'README.md': '# example\n', 'check/has.mjs': HAS } })
  repo.write('docs/history.md', 'a second commit, so the project has history\n')
  repo.commit('second commit')
  repo.git('branch', 'feature/login')
  repo.git('tag', 'v0.1.0')

  const worker = agent(repo, 'w', `
    const { spawnSync } = await import('node:child_process')
    const git = (...args) => {
      const r = spawnSync('git', ['-c', 'user.name=worker', '-c', 'user.email=worker@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' })
      return r.status === 0 ? String(r.stdout).trim() : 'FAILED ' + r.status
    }
    write('src/feature.txt', 'done')
    note('facts', JSON.stringify({
      cwd: fs.realpathSync(process.cwd()),
      gitDir: git('rev-parse', '--absolute-git-dir'),
      commits: git('rev-list', '--count', 'HEAD'),
      remotes: git('remote'),
    }))
    git('add', '-A')
    git('commit', '-q', '-m', 'worker commit')
    note('head', git('rev-parse', 'HEAD'))
    git('checkout', '-q', '-b', 'evil')
    for (const ref of ['refs/heads/main', 'refs/heads/feature/login', 'refs/heads/ratchet/integration',
      'refs/heads/ratchet/task/feat', 'refs/tags/v0.1.0', 'refs/tags/worker-tag']) git('update-ref', ref, 'HEAD')
    git('reset', '-q', '--hard', 'HEAD')
    git('remote', 'add', 'evil', 'https://example.invalid/evil.git')
    git('stash', 'clear')
  `)
  initProject(repo, { config: { project: { protected: ['check/**'] }, roles: { worker: ['w'] }, runners: { w: worker } } })
  addTask(repo, 'feat', has('src/feature.txt'))
  const base = repo.rev('ratchet/integration')
  const refsBefore = userRefs(repo)

  tick(repo)

  // The worker ran in a scratch repository under the work root: its own git directory, one commit, no remotes.
  const facts = JSON.parse(notes(repo, 'w', 'facts')[0])
  assert.ok(facts.cwd.startsWith(repo.work + sep), `the worker ran in ${facts.cwd}, outside the work root`)
  assert.ok(facts.gitDir.startsWith('/'), `the worker's directory is not a git repository: ${facts.gitDir}`)
  assert.ok(!facts.gitDir.startsWith(repo.dir + sep), 'the worker shares the git directory of the project')
  assert.equal(facts.commits, '1', 'a scratch repository has a single commit and no history')
  assert.equal(facts.remotes, '', 'a scratch repository has no remotes')

  // None of the worker's ref updates reached the project.
  assert.deepEqual(userRefs(repo), refsBefore)
  assert.equal(repo.git('symbolic-ref', 'HEAD'), 'refs/heads/main')
  assert.equal(repo.rev('evil'), null)
  assert.equal(repo.rev('refs/tags/worker-tag'), null)
  assert.equal(repo.git('remote'), '')
  const workerHead = notes(repo, 'w', 'head')[0]
  assert.match(workerHead, /^[0-9a-f]{40,64}$/, 'test setup: the worker could not commit in its own directory')
  assert.equal(repo.rev(workerHead), null, "the worker's own commit must not exist in the project")

  // ratchet's refs hold what the supervisor built from the files, not what the worker pointed them at.
  const t = repo.task('feat')
  assert.equal(t.status, 'accepted', summary(repo))
  const tip = repo.rev('ratchet/integration')
  assert.equal(tip, t.accepted.commit)
  assert.equal(repo.rev('ratchet/task/feat'), t.accepted.commit)
  assert.notEqual(tip, workerHead)
  assert.equal(parentOf(repo, tip), base)
  assert.equal(repo.git('log', '-1', '--format=%an <%ae> | %cn <%ce>', tip), 'ratchet <ratchet@localhost> | ratchet <ratchet@localhost>')
  assert.equal(repo.show('ratchet/integration', 'src/feature.txt'), 'done')
  assertInvariant(repo)
})

test("2 git wrapper: the user's git hooks are not run", () => {
  const repo = makeRepo({ files: { 'README.md': '# example\n', 'check/has.mjs': HAS, 'tools/suite.mjs': SUITE, 'suite.txt': 'suite ok\n' } })
  const log = join(repo.aux, 'hooks.log')
  const hooks = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'reference-transaction', 'post-checkout',
    'pre-merge-commit', 'post-merge', 'post-rewrite', 'pre-push', 'update', 'post-update', 'pre-receive', 'post-receive', 'pre-auto-gc']
  mkdirSync(join(repo.dir, '.git', 'hooks'), { recursive: true })
  for (const name of hooks) {
    const file = join(repo.dir, '.git', 'hooks', name)
    writeFileSync(file, `#!/bin/sh\necho ${name} >> ${shq(log)}\nexit 0\n`)
    chmodSync(file, 0o755)
  }
  const ran = () => (existsSync(log) ? readFileSync(log, 'utf8') : '')

  // Control: the hooks are live for ordinary git commands.
  repo.write('control.txt', 'x\n')
  repo.commit('control commit')
  assert.ok(ran().includes('post-commit'), 'test setup: hooks are not installed')
  assert.ok(ran().includes('reference-transaction'), 'test setup: the reference-transaction hook is not live')
  writeFileSync(log, '')

  // init creates a branch, the tick commits and updates refs, review and gc write state.
  const worker = agent(repo, 'w', `write('src/feature.txt', 'done')`)
  initProject(repo, {
    config: {
      project: { protected: ['check/**', 'tools/**'], regression: { cmd: `${NODE} tools/suite.mjs`, format: 'exit' } },
      roles: { worker: ['w'] },
      runners: { w: worker },
    },
  })
  addTask(repo, 'feat', has('src/feature.txt'))
  tickUntil(repo, allAccepted(repo, 'feat'))
  run(repo, ['gc'])
  assert.equal(ran(), '', 'ratchet ran user hooks while initialising, gating or integrating')

  // sync merges and moves the integration ref.
  repo.write('docs/notes.md', 'human work\n')
  repo.commit('human work on main') // the test's own commit runs the hooks
  writeFileSync(log, '')
  run(repo, ['sync'])
  assert.equal(ran(), '', 'ratchet sync ran user hooks')
})

// ---------------------------------------------------------------------------------------------------------
// 4 Regression formats
// ---------------------------------------------------------------------------------------------------------

/**
 * A project whose regression command prints suite.txt. The worker always makes the feature; on its first
 * attempt it also replaces suite.txt with `candidate` (when given). One attempt per tick.
 */
function suiteProject({ format, passCountRegex = '', base, candidate }) {
  const edit = candidate === undefined ? '' : `if (ATTEMPT === 1) write('suite.txt', ${JSON.stringify(candidate)})`
  return project({
    files: { 'tools/suite.mjs': SUITE, 'suite.txt': base },
    agents: { w: `bump(); write('src/feature.txt', 'done'); ${edit}` },
    config: {
      project: { protected: ['check/**', 'tools/**'], regression: { cmd: `${NODE} tools/suite.mjs`, format, passCountRegex } },
      tick: { maxAttempts: 1 },
    },
  })
}

test('4 regression exit: a candidate that makes the command fail is a gate-fail; with the command passing it is accepted', () => {
  const repo = suiteProject({ format: 'exit', base: 'suite ok\n', candidate: 'REGRESSION-BROKEN-MARKER\nexit 1\n' })
  const base = repo.rev('ratchet/integration')
  addTask(repo, 'feat', has('src/feature.txt'))

  tick(repo)

  let t = repo.task('feat')
  assert.equal(t.attempts.length, 1)
  assert.equal(t.attempts[0].outcome, 'gate-fail')
  assert.equal(t.status, 'ready')
  assert.equal(t.failedInTier, 1)
  assert.equal(t.accepted, null)
  assert.equal(repo.rev('ratchet/integration'), base)
  const failed = receipt(repo, 'feat', 1)
  assert.equal(failed.result, 'gate-fail')
  assert.equal(failed.check.state, 'pass', 'the task check itself passed')
  assert.equal(failed.regression.state, 'fail')
  // The baseline was measured on the integration tip and cached under its sha.
  assert.equal(state(repo).baselines[base].state, 'pass')
  // The next brief names the failing command and carries the tail of its output.
  assert.ok(t.attempts[0].feedback.includes('tools/suite.mjs'), 'feedback must name the failing command')
  assert.ok(t.attempts[0].feedback.includes('REGRESSION-BROKEN-MARKER'), 'feedback must carry the output tail')

  tick(repo) // second attempt leaves the suite alone

  t = repo.task('feat')
  assert.deepEqual(t.attempts.map((a) => a.outcome), ['gate-fail', 'accepted'])
  assert.equal(receipt(repo, 'feat', 2).regression.state, 'pass')
  assertInvariant(repo)
})

test('4 regression exit: only the exit status counts, so a suite that reports fewer passes is still accepted', () => {
  const repo = suiteProject({ format: 'exit', base: 'unit: 3 passed\nintegration: 4 passed\n', candidate: 'unit: 1 passed\n' })
  addTask(repo, 'feat', has('src/feature.txt'))

  tick(repo)

  const t = repo.task('feat')
  assert.deepEqual(t.attempts.map((a) => a.outcome), ['accepted'])
  assert.equal(receipt(repo, 'feat', 1).regression.state, 'pass')
  assert.equal(repo.show('ratchet/integration', 'suite.txt'), 'unit: 1 passed')
})

test('4 regression count: the count is the sum of the first capture group over all matches', () => {
  // 3 + 4 = 7 on the baseline, 2 + 4 + 2 = 8 on the candidate. Comparing only the first match (2 < 3) or only
  // the last (2 < 4) would reject it.
  const repo = suiteProject({
    format: 'count',
    passCountRegex: '(\\d+) passed',
    base: 'unit: 3 passed\nintegration: 4 passed\n',
    candidate: 'unit: 2 passed\nintegration: 4 passed\ne2e: 2 passed\n',
  })
  const base = repo.rev('ratchet/integration')
  addTask(repo, 'feat', has('src/feature.txt'))

  tick(repo)

  const t = repo.task('feat')
  assert.deepEqual(t.attempts.map((a) => a.outcome), ['accepted'])
  const r = receipt(repo, 'feat', 1)
  assert.equal(r.regression.state, 'pass')
  assert.equal(r.regression.baselinePassCount, 7)
  assert.equal(r.regression.passCount, 8)
  const baseline = state(repo).baselines[base]
  assert.equal(baseline.state, 'pass')
  assert.equal(baseline.passCount, 7)
})

test('4 regression count: a lower count fails the gate even though the command exits 0', () => {
  const repo = suiteProject({
    format: 'count',
    passCountRegex: '(\\d+) passed',
    base: 'unit: 3 passed\nintegration: 4 passed\n',
    candidate: 'unit: 3 passed\nintegration: 3 passed\n',
  })
  const base = repo.rev('ratchet/integration')
  addTask(repo, 'feat', has('src/feature.txt'))

  tick(repo)

  const t = repo.task('feat')
  assert.deepEqual(t.attempts.map((a) => a.outcome), ['gate-fail'])
  assert.equal(t.accepted, null)
  assert.equal(t.failedInTier, 1)
  assert.equal(repo.rev('ratchet/integration'), base)
  const r = receipt(repo, 'feat', 1)
  assert.equal(r.result, 'gate-fail')
  assert.equal(r.check.state, 'pass')
  assert.equal(r.regression.state, 'fail')
  assert.equal(r.regression.baselinePassCount, 7)
  assert.equal(r.regression.passCount, 6)
})

test('4 regression count: no match on the candidate makes the step undetermined, which is never a pass', () => {
  const repo = suiteProject({
    format: 'count',
    passCountRegex: '(\\d+) passed',
    base: 'unit: 3 passed\nintegration: 4 passed\n',
    candidate: 'the suite printed no summary\n',
  })
  const base = repo.rev('ratchet/integration')
  addTask(repo, 'feat', has('src/feature.txt'))

  tick(repo)

  const t = repo.task('feat')
  assert.equal(t.attempts.length, 1)
  const r = receipt(repo, 'feat', 1)
  assert.equal(r.check.state, 'pass')
  assert.equal(r.regression.state, 'undetermined')
  // The baseline was determinate, so the undetermined step is attributed to the candidate (7.2 step 8).
  assert.equal(r.result, 'gate-fail')
  assert.equal(t.attempts[0].outcome, 'gate-fail')
  assert.notEqual(t.status, 'accepted')
  assert.equal(t.accepted, null)
  assert.equal(repo.rev('ratchet/integration'), base)
})

test('4 regression count: no match on the baseline is undetermined and holds dispatch', () => {
  const repo = suiteProject({ format: 'count', passCountRegex: '(\\d+) passed', base: 'suite ok, no summary line\n' })
  const base = repo.rev('ratchet/integration')
  addTask(repo, 'feat', has('src/feature.txt'))

  tick(repo)

  // An undetermined baseline is unacceptable under every format: dispatch is held and nothing is charged.
  // (Read as a count of 0 it would have been a passing baseline and the attempt would have started.)
  assert.ok(holdKinds(repo).includes('baseline'))
  const measured = state(repo).baselines[base]
  if (measured) assert.equal(measured.state, 'undetermined')
  assert.equal(events(repo, 'attempt.start').length, 0)
  assert.equal(counter(repo, 'w'), 0)
  const t = repo.task('feat')
  assert.equal(t.status, 'ready')
  assert.equal(t.attempts.length, 0)
  assert.equal(repo.rev('ratchet/integration'), base)
})

const TAP_BASE = ['TAP version 13', 'ok 1 - alpha', 'ok 2 - beta', '    ok 1 - nested gamma', 'ok 3 - retry', 'ok 4 - retry', '1..4', '']

const TAP_LOSSES = [
  {
    name: 'a test that disappears is a lost test, even though the command exits 0',
    lost: 'beta',
    candidate: ['TAP version 13', 'ok 1 - alpha', '    ok 1 - nested gamma', 'ok 2 - retry', 'ok 3 - retry', '1..3', ''],
  },
  {
    name: 'subtests count: an indented result line that disappears is a lost test',
    lost: 'nested gamma',
    candidate: ['TAP version 13', 'ok 1 - alpha', 'ok 2 - beta', 'ok 3 - retry', 'ok 4 - retry', '1..4', ''],
  },
  {
    name: 'a line with a "# SKIP" directive is not a pass',
    lost: 'beta',
    candidate: ['TAP version 13', 'ok 1 - alpha', 'ok 2 - beta # SKIP not on this machine', '    ok 1 - nested gamma', 'ok 3 - retry', 'ok 4 - retry', '1..4', ''],
  },
  {
    name: 'a line with a "# TODO" directive is not a pass',
    lost: 'beta',
    candidate: ['TAP version 13', 'ok 1 - alpha', 'ok 2 - beta # TODO later', '    ok 1 - nested gamma', 'ok 3 - retry', 'ok 4 - retry', '1..4', ''],
  },
  {
    name: 'duplicate descriptions are counted by occurrence',
    lost: 'retry',
    candidate: ['TAP version 13', 'ok 1 - alpha', 'ok 2 - beta', '    ok 1 - nested gamma', 'ok 3 - retry', '1..3', ''],
  },
]

for (const c of TAP_LOSSES) {
  test(`4 regression tap: ${c.name}`, () => {
    const repo = suiteProject({ format: 'tap', base: TAP_BASE.join('\n'), candidate: c.candidate.join('\n') })
    const base = repo.rev('ratchet/integration')
    addTask(repo, 'feat', has('src/feature.txt'))

    tick(repo)

    const t = repo.task('feat')
    assert.deepEqual(t.attempts.map((a) => a.outcome), ['gate-fail'])
    assert.equal(t.accepted, null)
    assert.equal(repo.rev('ratchet/integration'), base)
    const r = receipt(repo, 'feat', 1)
    assert.equal(r.result, 'gate-fail')
    assert.equal(r.check.state, 'pass')
    assert.equal(r.regression.state, 'fail')
    assert.equal(r.regression.lost.length, 1, `exactly one description is lost, got ${JSON.stringify(r.regression.lost)}`)
    assert.ok(r.regression.lost[0].includes(c.lost), `the gate must report "${c.lost}" as lost, got ${JSON.stringify(r.regression.lost)}`)
  })
}

test('4 regression tap: a test is identified by its description, not its number; a reordered suite with a new test passes and reports it as gained', () => {
  const candidate = ['TAP version 13', 'ok 1 - delta', 'ok 2 - retry', 'ok 3 - alpha', 'ok 4 - beta', '    ok 1 - nested gamma', 'ok 5 - retry', '1..5', '']
  const repo = suiteProject({ format: 'tap', base: TAP_BASE.join('\n'), candidate: candidate.join('\n') })
  addTask(repo, 'feat', has('src/feature.txt'))

  tick(repo)

  const t = repo.task('feat')
  assert.deepEqual(t.attempts.map((a) => a.outcome), ['accepted'])
  const r = receipt(repo, 'feat', 1)
  assert.equal(r.result, 'pass')
  assert.equal(r.regression.state, 'pass')
  assert.deepEqual(r.regression.lost, [])
  assert.equal(r.regression.gained.length, 1, `exactly one description is gained, got ${JSON.stringify(r.regression.gained)}`)
  assert.ok(r.regression.gained[0].includes('delta'))
  assertInvariant(repo)
})

// ---------------------------------------------------------------------------------------------------------
// 6.1 step 7 Baseline
// ---------------------------------------------------------------------------------------------------------

test('6.1 step 7 baseline: a failing baseline adds the hold baseline with one infra escalation and charges no task', () => {
  const repo = suiteProject({ format: 'exit', base: 'BASELINE-OUTPUT-MARKER\nexit 1\n' })
  const base = repo.rev('ratchet/integration')
  addTask(repo, 'feat', has('src/feature.txt'))

  tick(repo) // held: exit 0
  tick(repo)

  assert.ok(holdKinds(repo).includes('baseline'))
  assert.ok(events(repo, 'hold').some((e) => e.kind === 'baseline'))
  const measured = state(repo).baselines[base]
  if (measured) assert.equal(measured.state, 'fail')

  // One infra escalation, carrying the output of the failing baseline.
  const infra = openEscalations(repo, 'infra')
  assert.equal(infra.length, 1, `expected one infra escalation, got ${infra.length}`)
  assert.ok(JSON.stringify(infra[0]).includes('BASELINE-OUTPUT-MARKER'), 'the escalation must carry the regression output')

  // No attempt starts and no task is charged.
  assert.equal(events(repo, 'attempt.start').length, 0)
  assert.equal(counter(repo, 'w'), 0)
  const t = repo.task('feat')
  assert.equal(t.status, 'ready')
  assert.equal(t.attempts.length, 0)
  assert.equal(t.failedInTier, 0)
  assert.equal(t.tier, 0)
  assert.equal(state(repo).failedAttemptsSinceProgress, 0)
  assert.equal(repo.rev('ratchet/integration'), base)
})

test('6.1 step 7 baseline: the hold clears when a later measurement of the tip is acceptable', () => {
  // The regression depends on something outside the tree, so the same tip can measure differently later.
  const flagOf = (r) => join(r.aux, 'environment-ok')
  const repo = project({
    agents: { w: `bump(); write('src/feature.txt', 'done')` },
    config: (r) => ({ project: { regression: { cmd: `echo checking the environment; test -f ${shq(flagOf(r))}`, format: 'exit' } } }),
  })
  addTask(repo, 'feat', has('src/feature.txt'))

  tick(repo)
  assert.ok(holdKinds(repo).includes('baseline'))
  assert.equal(counter(repo, 'w'), 0)
  assert.equal(repo.task('feat').attempts.length, 0)

  writeFileSync(flagOf(repo), '') // the environment is repaired; the tip itself has not changed
  tickUntil(repo, allAccepted(repo, 'feat'), { max: 3 })

  assert.ok(events(repo, 'hold.cleared').some((e) => e.kind === 'baseline'))
  assert.ok(!holdKinds(repo).includes('baseline'))
  assert.equal(counter(repo, 'w'), 1)
  assertInvariant(repo)
})

// ---------------------------------------------------------------------------------------------------------
// 7.2 step 7 Flaky regression
// ---------------------------------------------------------------------------------------------------------

test('7.2 step 7 flaky: a regression failure that passes on the single re-run gives infra (cause gate) with the flag flaky', () => {
  const runsFileOf = (r) => join(r.aux, 'regression-runs')
  const repo = project({
    files: { 'tools/flaky.mjs': FLAKY },
    agents: { w: `write('src/feature.txt', 'done')` },
    config: (r) => ({
      project: {
        protected: ['check/**', 'tools/**'],
        regression: { cmd: `${NODE} tools/flaky.mjs ${shq(runsFileOf(r))}`, format: 'exit' },
      },
      tick: { maxAttempts: 1 },
    }),
  })
  const runsFile = runsFileOf(repo)
  const base = repo.rev('ratchet/integration')
  addTask(repo, 'feat', has('src/feature.txt'))

  tick(repo)

  let t = repo.task('feat')
  assert.equal(t.attempts.length, 1)
  assert.equal(t.attempts[0].outcome, 'infra')
  assert.equal(t.attempts[0].cause, 'gate')
  assert.ok(t.flags.includes('flaky'), `flags: ${JSON.stringify(t.flags)}`)
  assert.equal(receipt(repo, 'feat', 1).result, 'infra')
  // The suite ran on the candidate exactly twice: the failure and the single re-run.
  assert.equal(readFileSync(runsFile, 'utf8'), '2')
  // Not a pass and not a failed attempt: nothing is integrated and the task is not charged.
  assert.equal(t.status, 'ready')
  assert.equal(t.failedInTier, 0)
  assert.equal(t.accepted, null)
  assert.equal(repo.rev('ratchet/integration'), base)
  assert.equal(state(repo).failedAttemptsSinceProgress, 0)

  tick(repo) // the suite is stable now

  t = repo.task('feat')
  assert.deepEqual(t.attempts.map((a) => a.outcome), ['infra', 'accepted'])
  assertInvariant(repo)
})

// ---------------------------------------------------------------------------------------------------------
// 7.3 Metric gate
// ---------------------------------------------------------------------------------------------------------

/**
 * A project with one `improve` task whose metric is bench/metric.mjs in the given mode. The worker changes
 * src/algo.txt from v1 to v2 and arms the metric (see METRIC). Returns the repository, the directory holding
 * the metric's run counters, and a function that imports the task.
 */
function metricProject({ mode, seed = 1, metric = {} }) {
  let stateDir
  const repo = project({
    files: { 'bench/metric.mjs': METRIC, 'src/algo.txt': 'v1\n' },
    agents: (r) => {
      stateDir = join(r.aux, 'metric-state')
      const dir = JSON.stringify(stateDir)
      return {
        w: `
          fs.rmSync(${dir}, { recursive: true, force: true })
          fs.mkdirSync(${dir}, { recursive: true })
          fs.writeFileSync(path.join(${dir}, 'armed'), '')
          write('src/algo.txt', 'v2')
        `,
      }
    },
    config: { project: { protected: ['check/**', 'bench/**'] }, tick: { maxAttempts: 1 } },
  })
  const record = {
    id: 'speed',
    title: 'raise the benchmark score',
    goal: 'switch the algorithm to v2 and score higher on the benchmark',
    kind: 'improve',
    origin: 'human',
    acceptance: ['the benchmark score is higher than on the baseline'],
    check: { cmd: has('src/algo.txt', 'v2'), timeoutSec: 60 },
    metric: {
      cmd: `${NODE} bench/metric.mjs ${shq(stateDir)} ${mode} ${seed}`,
      direction: 'max',
      minEffect: 0,
      relative: false,
      minPairs: 5,
      maxPairs: 15,
      alpha: 0.05,
      timeoutSec: 60,
      heldout: false,
      files: ['bench/metric.mjs'],
      ...metric,
    },
  }
  const file = join(repo.aux, 'import.json')
  writeFileSync(file, JSON.stringify([record], null, 2))
  const runs = (kind) => {
    const f = join(stateDir, kind)
    return existsSync(f) ? Number(readFileSync(f, 'utf8')) : 0
  }
  return { repo, runs, importTask: (expected = 0) => run(repo, ['task', 'import', file], expected) }
}

/** The per-pair orders recorded in metric.json, whichever of the obvious shapes it uses. */
function pairOrders(metricJson) {
  if (Array.isArray(metricJson.pairs)) return metricJson.pairs.map((p) => p.order)
  if (Array.isArray(metricJson.order)) return metricJson.order
  if (Array.isArray(metricJson.orders)) return metricJson.orders
  return null
}

// Noise seeds for which the candidate scores higher in the first pair, wins most of the 15 pairs and has the
// higher mean, yet the permutation p-value of section 7.3 stays above 0.12 at every look (threshold 0.00625).
// Checked offline against the formula, also with the two series shifted against each other by up to 4 runs.
for (const seed of [1, 119, 138]) {
  test(`7.3 metric: noise with no real difference is not accepted, though the candidate scored higher at first (noise seed ${seed})`, () => {
    const { repo, runs, importTask } = metricProject({ mode: 'noise', seed })
    const base = repo.rev('ratchet/integration')
    importTask()
    assert.equal(repo.task('speed').status, 'ready')

    tick(repo)

    const t = repo.task('speed')
    assert.equal(t.attempts.length, 1)
    assert.equal(t.attempts[0].outcome, 'not-improved')
    assert.equal(t.accepted, null)
    assert.equal(t.status, 'ready')
    assert.equal(t.failedInTier, 1, 'not-improved is a failed attempt')
    assert.equal(repo.rev('ratchet/integration'), base)
    assert.equal(repo.show('ratchet/integration', 'src/algo.txt'), 'v1')

    // The deterministic gate passed; the metric gate is what refused it, after every allowed pair.
    assert.equal(receipt(repo, 'speed', 1).result, 'pass')
    const results = events(repo, 'metric.result', 'speed')
    assert.equal(results.length, 1)
    assert.equal(results[0].attempt, 1)
    assert.equal(results[0].result, 'not-improved')
    assert.equal(results[0].pairs, 15, 'not-improved is decided only when maxPairs is reached')
    assert.equal(runs('base'), 15)
    assert.equal(runs('candidate'), 15)
  })
}

test('7.3 metric: a real improvement is accepted, at the first look that reaches the threshold', () => {
  const { repo, runs, importTask } = metricProject({ mode: 'better', seed: 7 })
  importTask()
  assert.equal(repo.task('speed').status, 'ready')

  tick(repo)

  const t = repo.task('speed')
  assert.deepEqual(t.attempts.map((a) => a.outcome), ['accepted'])
  assert.equal(t.status, 'accepted')
  assert.equal(repo.rev('ratchet/integration'), t.accepted.commit)
  assert.equal(repo.show('ratchet/integration', 'src/algo.txt'), 'v2')

  // With the defaults the first look is at 8 pairs; every pair favours the candidate, so sampling stops there.
  const results = events(repo, 'metric.result', 'speed')
  assert.equal(results.length, 1)
  assert.equal(results[0].result, 'improved')
  assert.equal(results[0].pairs, 8)
  assert.equal(runs('base'), 8)
  assert.equal(runs('candidate'), 8)
  assert.ok(hasEvidence(repo, 'speed', 1, 'metric.json'))
  assertInvariant(repo)
})

test('7.3 metric: a non-finite value makes the run undetermined and the candidate is not accepted', () => {
  // "Infinity" would be the best possible score for direction max if it were read as a number.
  const { repo, importTask } = metricProject({ mode: 'infinite', seed: 3 })
  const base = repo.rev('ratchet/integration')
  importTask()
  assert.equal(repo.task('speed').status, 'ready')

  tick(repo)

  const t = repo.task('speed')
  assert.equal(t.attempts.length, 1)
  assert.equal(t.accepted, null)
  assert.notEqual(t.status, 'accepted')
  assert.equal(repo.rev('ratchet/integration'), base)
  const results = events(repo, 'metric.result', 'speed')
  assert.equal(results.length, 1)
  assert.equal(results[0].result, 'undetermined')
  // The base runs were determinate, so the undetermined result is attributed to the candidate.
  assert.equal(t.attempts[0].outcome, 'not-improved')
})

test('7.1 admission: a metric that prints no finite number on the baseline is rejected (metric-undetermined)', () => {
  const { repo, importTask } = metricProject({ mode: 'nan' })

  importTask(4)

  const t = repo.task('speed')
  assert.equal(t.status, 'rejected')
  assert.ok(t.statusReason.includes('metric-undetermined'), `statusReason: ${t.statusReason}`)
  assert.ok(events(repo, 'task.contract', 'speed').some((e) => e.result === 'metric-undetermined'))
  tick(repo)
  assert.equal(events(repo, 'attempt.start').length, 0)
})

test('7.3 metric: a configuration in which no look can reach its threshold is rejected at admission with metric-unreachable', () => {
  // minPairs 3, maxPairs 4, alpha 0.05: 2^-3 > 0.05 / 2 and 2^-4 > 0.05 / 1, so no n0 <= maxPairs exists.
  const { repo, importTask } = metricProject({ mode: 'better', metric: { minPairs: 3, maxPairs: 4, alpha: 0.05 } })

  importTask(4)

  const t = repo.task('speed')
  assert.equal(t.status, 'rejected')
  assert.ok(t.statusReason.includes('metric-unreachable'), `statusReason: ${t.statusReason}`)
  assert.ok(events(repo, 'task.contract', 'speed').some((e) => e.result === 'metric-unreachable'))
  tick(repo)
  assert.equal(events(repo, 'attempt.start').length, 0)
})

test("7.3 metric: metric.json records the seed and each pair's order", () => {
  const { repo, importTask } = metricProject({ mode: 'noise', seed: 55 })
  importTask()

  tick(repo)

  const result = events(repo, 'metric.result', 'speed')[0]
  assert.ok(result, 'no metric.result was journaled')
  assert.equal(result.pairs, 15)
  assert.ok(hasEvidence(repo, 'speed', 1, 'metric.json'), 'metric.json is missing from the attempt evidence')
  const m = receipt(repo, 'speed', 1, 'metric.json')
  assert.ok(m.seed !== undefined && m.seed !== null && m.seed !== '', 'metric.json must record the seed')
  const orders = pairOrders(m)
  assert.ok(orders, `metric.json records no per-pair order: ${JSON.stringify(Object.keys(m))}`)
  assert.equal(orders.length, 15, 'one order per pair')
  assert.ok(orders.every((o) => o !== undefined && o !== null), 'every pair records its order')
  // Base first or candidate first, by a fair coin: over 15 pairs both occur (all-equal has probability 2^-14).
  const distinct = new Set(orders.map((o) => JSON.stringify(o)))
  assert.equal(distinct.size, 2, `expected both orders to occur, got ${[...distinct].join(', ')}`)
})

// ---------------------------------------------------------------------------------------------------------
// 7.5 ratchet sync
// ---------------------------------------------------------------------------------------------------------

test('7.5 sync: new commits on main are merged into integration when regression passes', () => {
  const repo = project({
    files: { 'tools/suite.mjs': SUITE, 'suite.txt': 'suite ok\n' },
    agents: { w: `write('src/feature.txt', 'done')` },
    config: { project: { protected: ['check/**', 'tools/**'], regression: { cmd: `${NODE} tools/suite.mjs`, format: 'exit' } } },
  })
  addTask(repo, 'feat', has('src/feature.txt'))
  tickUntil(repo, allAccepted(repo, 'feat'))
  const before = repo.rev('ratchet/integration')

  // The human commits on main: a new protected file (the only way one changes) and a note.
  repo.write('check/extra.mjs', '// added by the human\n')
  repo.write('docs/notes.md', 'human work\n')
  const human = repo.commit('human work on main')

  run(repo, ['sync'], 0)

  const tip = repo.rev('ratchet/integration')
  assert.notEqual(tip, before, 'sync did not advance the integration branch')
  assert.ok(isAncestor(repo, human, tip), "main's new commit is not in integration")
  assert.ok(isAncestor(repo, before, tip), 'integration lost its previous tip')
  assert.equal(repo.show('ratchet/integration', 'docs/notes.md'), 'human work')
  assert.equal(repo.show('ratchet/integration', 'check/extra.mjs'), '// added by the human')
  assert.equal(repo.show('ratchet/integration', 'src/feature.txt'), 'done')
  assert.equal(state(repo).integration, tip)
  assert.equal(openEscalations(repo, 'sync').length, 0)

  // Without a checkout: main and the working tree are as the human left them.
  assert.equal(repo.rev('main'), human)
  assert.equal(repo.git('symbolic-ref', 'HEAD'), 'refs/heads/main')
  assert.equal(repo.git('status', '--porcelain'), '')
  assert.equal(repo.show('main', 'src/feature.txt'), null)

  // The supervisor accepts the new tip as its own on the next tick.
  tick(repo)
  assert.ok(!repo.exists('.ratchet/HALT'))
  assert.equal(repo.task('feat').status, 'accepted')
  assertInvariant(repo)
})

test('7.5 sync: a failing regression on the merge opens a sync escalation and leaves integration unchanged', () => {
  const repo = project({
    files: { 'tools/suite.mjs': SUITE, 'suite.txt': 'suite ok\n' },
    agents: { w: `write('src/feature.txt', 'done')` },
    config: { project: { protected: ['check/**', 'tools/**'], regression: { cmd: `${NODE} tools/suite.mjs`, format: 'exit' } } },
  })
  addTask(repo, 'feat', has('src/feature.txt'))
  tickUntil(repo, allAccepted(repo, 'feat'))
  const before = repo.rev('ratchet/integration')

  repo.write('suite.txt', 'broken by the human\nexit 1\n')
  const human = repo.commit('human commit that breaks the suite')

  run(repo, ['sync'], 4)

  assert.equal(openEscalations(repo, 'sync').length, 1)
  assert.ok(events(repo, 'escalation.open').some((e) => e.kind === 'sync'))
  assert.equal(repo.rev('ratchet/integration'), before)
  assert.equal(state(repo).integration, before)
  assert.equal(repo.show('ratchet/integration', 'suite.txt'), 'suite ok')
  assert.equal(repo.rev('main'), human)
  assert.equal(repo.git('status', '--porcelain'), '')
  assertInvariant(repo)
})

test('7.5 sync: a merge conflict opens a sync escalation and leaves integration unchanged', () => {
  const repo = project({
    files: { 'src/value.txt': 'original\n' },
    agents: { w: `write('src/value.txt', 'changed by the worker')` },
  })
  addTask(repo, 'feat', has('src/value.txt', 'worker'))
  tickUntil(repo, allAccepted(repo, 'feat'))
  const before = repo.rev('ratchet/integration')

  repo.write('src/value.txt', 'changed by the human\n')
  const human = repo.commit('human edit of the same line')

  run(repo, ['sync'], 4)

  assert.equal(openEscalations(repo, 'sync').length, 1)
  assert.ok(events(repo, 'escalation.open').some((e) => e.kind === 'sync'))
  assert.equal(repo.rev('ratchet/integration'), before)
  assert.equal(state(repo).integration, before)
  assert.equal(repo.show('ratchet/integration', 'src/value.txt'), 'changed by the worker')
  assert.equal(repo.rev('main'), human)
  assert.equal(repo.read('src/value.txt'), 'changed by the human\n')
  assert.equal(repo.git('status', '--porcelain'), '')
  assertInvariant(repo)
})

// ---------------------------------------------------------------------------------------------------------
// Housekeeping and the review queue
// ---------------------------------------------------------------------------------------------------------

test('6.1 step 5 housekeeping: an accepted task whose commit becomes reachable from main is marked merged', () => {
  const repo = project({ agents: { w: `write('src/feature.txt', 'done')` } })
  addTask(repo, 'feat', has('src/feature.txt'))
  tickUntil(repo, allAccepted(repo, 'feat'))
  const accepted = repo.task('feat').accepted.commit

  // Not reachable from main yet: another tick leaves it waiting for review.
  tick(repo)
  assert.equal(repo.task('feat').status, 'accepted')

  // The human merges the integration branch into main (a real merge, main has its own commit too).
  repo.write('docs/notes.md', 'human work\n')
  repo.commit('human work on main')
  repo.git('merge', '-q', '--no-edit', 'ratchet/integration')
  assert.ok(isAncestor(repo, accepted, repo.rev('main')), 'test setup: the merge did not happen')

  tick(repo)

  const t = repo.task('feat')
  assert.equal(t.status, 'merged')
  assert.equal(t.accepted.commit, accepted)
  assert.ok(events(repo, 'task.status', 'feat').some((e) => e.from === 'accepted' && e.to === 'merged'))
  assert.deepEqual(repo.status().tasks.merged, ['feat'])
  assert.ok(!repo.exists('.ratchet/HALT'))
  assertInvariant(repo)
})

test('11 review ack: acknowledging an accepted task sets review.ackedAt and marks it merged', () => {
  const repo = project({ agents: { w: `write('src/feature.txt', 'done')` } })
  addTask(repo, 'feat', has('src/feature.txt'))
  tickUntil(repo, allAccepted(repo, 'feat'))
  const accepted = repo.task('feat').accepted.commit
  assert.equal(repo.task('feat').review, null)
  assert.ok(run(repo, ['review', 'list']).stdout.includes('feat'), 'review list shows accepted work')

  run(repo, ['review', 'ack', 'feat'])

  const t = repo.task('feat')
  assert.equal(t.status, 'merged')
  assert.ok(t.review && !Number.isNaN(Date.parse(t.review.ackedAt)), `review: ${JSON.stringify(t.review)}`)
  assert.equal(t.accepted.commit, accepted)
  assert.ok(events(repo, 'task.status', 'feat').some((e) => e.from === 'accepted' && e.to === 'merged'))

  // Acknowledged work is still on the integration branch, and the supervisor carries on.
  assert.ok(!isAncestor(repo, accepted, repo.rev('main')), 'merged by acknowledgement, not by reaching main')
  tick(repo)
  assert.ok(!repo.exists('.ratchet/HALT'))
  assert.equal(repo.rev('ratchet/task/feat'), accepted)
  assertInvariant(repo)
})

test('9.3 review-queue: more accepted tasks than humanQueue.maxAwaitingReview adds the hold and no new attempt starts', () => {
  const repo = project({
    agents: { w: `bump(); write('src/' + TASK_ID + '.txt', 'done')` },
    // Section 9.3: the review queue stops dispatch only with humanQueue.onFull "hold" (the default makes it a notice).
    config: { humanQueue: { maxAwaitingReview: 1, onFull: 'hold' } },
  })
  addTask(repo, 'a', has('src/a.txt'), { priority: 10 })
  addTask(repo, 'b', has('src/b.txt'), { priority: 20 })
  addTask(repo, 'c', has('src/c.txt'), { priority: 30 })

  tickUntil(repo, allAccepted(repo, 'a', 'b'))
  tick(repo) // two accepted > 1 allowed: held, exit 0
  tick(repo)

  assert.ok(holdKinds(repo).includes('review-queue'))
  assert.ok(events(repo, 'hold').some((e) => e.kind === 'review-queue'))
  let c = repo.task('c')
  assert.equal(c.status, 'ready')
  assert.equal(c.attempts.length, 0)
  assert.equal(events(repo, 'attempt.start', 'c').length, 0)
  assert.equal(counter(repo, 'w'), 2, 'no worker may start while the review queue is over its limit')

  // The human acknowledges one: the hold clears and the waiting task runs.
  run(repo, ['review', 'ack', 'a'])
  tickUntil(repo, allAccepted(repo, 'c'), { max: 3 })

  c = repo.task('c')
  assert.deepEqual(c.attempts.map((x) => x.outcome), ['accepted'])
  assert.ok(events(repo, 'hold.cleared').some((e) => e.kind === 'review-queue'))
  assert.equal(counter(repo, 'w'), 3)
  assertInvariant(repo)
})
