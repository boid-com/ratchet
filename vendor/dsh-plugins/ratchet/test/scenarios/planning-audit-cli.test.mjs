/**
 * Black-box acceptance tests for planning (7.7), audit (7.6), dispatch holds (9.3), metrics (10),
 * the CLI (11) and `ratchet dsh setup` (12.2).
 *
 * Written from docs/DESIGN.md alone. Every test builds its own repository, drives ratchet through
 * the CLI with scripted fake agents, and asserts only on what the specification makes observable:
 * task records, journal events, git refs, files in the state directory and exit codes.
 *
 * Readings chosen where the specification leaves room (each is asserted as little as possible):
 * - 7.7 "a contract commit containing exactly that task's contractFiles": the tests accept a tree
 *   holding only those files and a tree of integration plus those files; either way the commit adds
 *   exactly the contract files relative to integration and nothing else the planner wrote.
 * - Section 3 "the item fails validation" for a bad contractFiles path: the tests accept a rejected
 *   task and an undetermined plan; either way nothing is admitted.
 * - 7.6: an audit that became due during dispatch runs at step 13 of that same tick (asserted only in
 *   the everyAccepted test; the other audit tests tick until the auditor has run).
 * - 7.6 "replan": a plan is due on that tick even with plan.auto false.
 * - 10: `metrics --json` is searched for each metric name at any depth, since the envelope that
 *   separates "all time" from "last 24 hours" is not specified.
 * - 11: an invalid config.json exits 3 before anything else happens, including on `tick`.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'
import { agent, cleanup, counter, initProject, makeRepo, notes, prompts, tmp } from '../helpers/kit.mjs'

after(() => cleanup())

// ---------------------------------------------------------------------------------------------
// Fixtures and helpers
// ---------------------------------------------------------------------------------------------

/** A tiny project: one source file and one protected check script that passes on it. */
const LIB = {
  'src/add.mjs': 'export const add = (a, b) => a + b\n',
  'test/add.check.sh': 'grep -q "a + b" src/add.mjs\n',
}

const TASK_STATUSES = ['proposed', 'rejected', 'ready', 'running', 'gated', 'accepted', 'merged', 'blocked', 'failed', 'satisfied', 'superseded']
// 'notes' added with section 9.8 (notes for the operator).
// 'lock' added with section 11.2 (who holds the supervisor lock).
// FLOW.md F5.2 added `assurance` to the documented keys (DESIGN.md section 11).
const STATUS_KEYS = ['assurance', 'attention', 'budget', 'canary', 'escalations', 'goalMet', 'halted', 'holds', 'integration', 'lock', 'notes', 'notices', 'paused', 'stoppedForHuman', 'tasks', 'tick']

/** Worker that ends normally without touching anything (outcome no-change). */
const IDLE = 'bump()'
/** Worker that makes the default human check (`test -f src/<id>.txt`) pass. */
const DO_TASK = `bump()
write('src/' + TASK_ID + '.txt', 'done')`
/** Worker that files a valid blocked report and changes nothing. */
const BLOCKED = `bump()
report({ status: 'blocked', blocker: 'ZZ-BLOCKER no access for ' + TASK_ID, request: 'ZZ-REQUEST grant access', resumeCondition: 'ZZ-RESUME when access is granted' })`

const CONTINUE = { verdict: 'continue', findings: [], questions: [] }
/** Audit evidence commands, run by the supervisor in a scratch repository of integration. */
const CMD_VIOLATION = 'echo "RATCHET-VIOLATION: input=add(1,2) expected=4 observed=3"; exit 1'
const CMD_FAIL_SILENT = 'echo "something looks wrong"; exit 1'
const CMD_PASS_WITH_LINE = 'echo "RATCHET-VIOLATION: input=x expected=y observed=z"; exit 0'
const CMD_CANNOT_RUN = 'echo "RATCHET-VIOLATION: input=x expected=y observed=z"; exit 127'

const sha256 = (data) => createHash('sha256').update(data).digest('hex')

/** Deep-merge plain objects; arrays and scalars in `extra` replace what is in `base`. */
function deep(base, extra) {
  if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) return extra
  const out = base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {}
  for (const [k, v] of Object.entries(extra)) out[k] = deep(out[k], v)
  return out
}

/**
 * A repository initialised as a ratchet project with `test/**` protected, a worker runner `w`
 * (idle unless given) and one `command` runner per entry of `agents` (name -> fake agent body).
 */
function project({ files = LIB, agents = {}, config = {}, goal } = {}) {
  const repo = makeRepo({ files })
  const runners = {}
  // Fake agents may record which environment variables name the state directory (none should).
  const preamble = `const ENV_NAMING_STATE_DIR = Object.entries(process.env).filter(([, v]) => v.includes(${JSON.stringify(repo.state())})).map(([k]) => k)\n`
  for (const [name, body] of Object.entries({ w: IDLE, ...agents })) runners[name] = agent(repo, name, preamble + body)
  const base = { project: { protected: ['test/**'] }, roles: { worker: ['w'] }, runners }
  initProject(repo, { goal, config: deep(base, config) })
  return repo
}

/** `ratchet tick`, asserting the exit code. */
function tick(repo, expected = 0, options) {
  const r = repo.run(['tick'], options)
  assert.equal(r.code, expected, `tick exited ${r.code}, expected ${expected}\n${r.stderr}`)
  return r
}

/** Tick until `predicate()` holds; fails after `maxTicks`. Returns the number of ticks run. */
function tickUntil(repo, predicate, maxTicks = 4) {
  for (let i = 1; i <= maxTicks; i++) {
    tick(repo)
    if (predicate()) return i
  }
  return assert.fail(`condition not reached within ${maxTicks} ticks`)
}

/** `ratchet task add` for a human task whose check is `test -f src/<id>.txt` unless given. */
function addTask(repo, id, { check = `test -f src/${id}.txt`, priority, extra = [] } = {}) {
  const args = ['task', 'add', '--id', id, '--title', `task ${id}`, '--goal', `make the check of ${id} pass`, '--check', check]
  if (priority !== undefined) args.push('--priority', String(priority))
  const r = repo.run([...args, ...extra])
  assert.equal(r.code, 0, `task add ${id} exited ${r.code}\n${r.stderr}`)
  return repo.task(id)
}

const events = (repo, type) => repo.journal().filter((e) => e.type === type)
const state = (repo) => repo.readState('state.json')
const holdKinds = (repo) => state(repo).holds.map((h) => h.kind)
const openEscalations = (repo, kind) =>
  repo.escalations().filter((e) => e.status === 'open' && (kind === undefined || e.kind === kind))

function byTitle(repo, title) {
  const found = repo.tasks().filter((t) => t.title === title)
  assert.equal(found.length, 1, `expected exactly one task titled "${title}", found ${found.length}`)
  return found[0]
}

/** Paths with the given `git diff --diff-filter` letter between two commits, sorted. */
function changedPaths(repo, from, to, filter) {
  const out = repo.git('diff', '--name-only', '--no-renames', `--diff-filter=${filter}`, from, to)
  return out ? out.split('\n').sort() : []
}

/** Every value stored under `key` at any depth of a JSON document. */
function valuesOf(node, key, found = []) {
  if (Array.isArray(node)) {
    for (const v of node) valuesOf(v, key, found)
  } else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (k === key) found.push(v)
      else valuesOf(v, key, found)
    }
  }
  return found
}

/** The first plain object at any depth of a JSON document that satisfies `predicate`, or undefined. */
function findObject(node, predicate) {
  if (Array.isArray(node)) {
    for (const v of node) {
      const hit = findObject(v, predicate)
      if (hit) return hit
    }
    return undefined
  }
  if (!node || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  for (const v of Object.values(node)) {
    const hit = findObject(v, predicate)
    if (hit) return hit
  }
  return undefined
}

/**
 * `metrics --json` reports each metric over all time and over the last 24 hours; the envelope is
 * not specified, so a metric is looked up by name wherever it appears. Everything in these tests
 * happens within the last day, so every occurrence must satisfy `check`.
 */
function assertMetric(metrics, key, check) {
  const values = valuesOf(metrics, key)
  assert.ok(values.length >= 1, `metrics --json has no "${key}"`)
  for (const v of values) check(v)
}

const readOrNull = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null)

// --- planner fixtures ---------------------------------------------------------------------------

/** One plan.json task whose contract file `test/<name>.check.sh` requires `src/<name>.txt`. */
const planned = (name, over = {}) => ({
  title: `add ${name}`,
  goal: `src/${name}.txt exists`,
  acceptance: [`src/${name}.txt exists`],
  check: { cmd: `sh test/${name}.check.sh`, timeoutSec: 30 },
  contractFiles: [`test/${name}.check.sh`],
  protected: [],
  scope: [],
  deps: [],
  priority: 100,
  ...over,
})

/** The contract file of `planned(name)`: fails until the worker creates `src/<name>.txt`. */
const contractFile = (name) => ({ [`test/${name}.check.sh`]: `test -f src/${name}.txt\n` })

/** Fake planner: writes `files` into its working directory, then plan.json with `tasks`. */
const plannerBody = ({ files = {}, tasks }) => `bump()
note('where', JSON.stringify({ cwd: process.cwd(), out: OUT_DIR, leaks: ENV_NAMING_STATE_DIR }))
for (const [rel, content] of Object.entries(${JSON.stringify(files)})) write(rel, content)
out('plan', ${JSON.stringify({ tasks })})`

function planRepo({ planner, worker = IDLE, config = {} }) {
  return project({ agents: { w: worker, p: planner }, config: deep({ roles: { planner: 'p' } }, config) })
}

// --- auditor fixtures ---------------------------------------------------------------------------

/** Fake auditor that writes the same audit.json on every call. */
const auditorBody = (audit) => `bump()
note('where', JSON.stringify({ cwd: process.cwd(), out: OUT_DIR, leaks: ENV_NAMING_STATE_DIR }))
out('audit', ${JSON.stringify(audit)})`

/** A project whose audit becomes due as soon as one task has been accepted. */
function auditRepo(auditor, { agents = {}, config = {} } = {}) {
  return project({
    agents: { w: DO_TASK, a: auditor, ...agents },
    config: deep({ roles: { auditor: 'a' }, audit: { everyTicks: 0, everyAccepted: 1 }, tick: { maxAttempts: 1 } }, config),
  })
}

/** Accept task `id`, which makes the audit due, and tick until the auditor has run once. */
function runAudit(repo, id = 'A') {
  addTask(repo, id, { priority: 1 })
  tickUntil(repo, () => counter(repo, 'a') >= 1)
  assert.equal(repo.task(id).status, 'accepted')
}

// --- DSH fixtures -------------------------------------------------------------------------------

/** A profile patch in the layout DSH writes: a top-level YAML array of rows. */
function profilePatch(route, model) {
  const llmRow = [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    `      ${route}:`,
    '        api: openai-completions',
    '        baseURL: http://127.0.0.1:18080/v1',
    `        apiKeyEnv: ${route.toUpperCase().replaceAll('-', '_')}_KEY`,
    '        models:',
    `          - id: ${model}`,
    '            contextWindow: 131072',
    '            maxTokens: 8192',
  ].join('\n')
  const text = [
    '- id: theme-settings',
    '  config:',
    '    mode: dark',
    llmRow,
    '- id: agent-default-model',
    '  config:',
    `    provider: ${route}`,
    `    model: ${model}`,
    '- id: session-title',
    '  disabled: true',
    '',
  ].join('\n')
  return { text, llmRow }
}

/** A fake DSH home holding `profiles/<name>/cordis.patch.yml` for each entry. */
function fakeDshHome(profiles) {
  const home = tmp('ratchet-dsh-home-')
  for (const [name, text] of Object.entries(profiles)) {
    mkdirSync(join(home, 'profiles', name), { recursive: true })
    writeFileSync(join(home, 'profiles', name, 'cordis.patch.yml'), text)
  }
  return home
}

/** Split an overlay (a top-level YAML array) into the text of each top-level row. */
function overlayRows(text) {
  const lines = text.split('\n')
  const first = lines.find((l) => /^\s*-\s/.test(l))
  if (first === undefined) return []
  const indent = first.match(/^\s*/)[0].length
  const rows = []
  for (const line of lines) {
    const m = line.match(/^(\s*)-\s/)
    if (m && m[1].length === indent) rows.push([line])
    else if (rows.length > 0) rows.at(-1).push(line)
  }
  return rows.map((r) => r.join('\n'))
}

/** Index of the top-level override row with this id (block or flow style), or -1. */
function findRow(rows, id) {
  const re = new RegExp(`(?:^|[\\s{,])id:\\s*['"]?${id}['"]?\\s*(?:[,}#]|$)`, 'm')
  return rows.findIndex((row) => !/^\s*-\s*insert:/.test(row) && re.test(row))
}

function dshRepo() {
  return project()
}

const overlayPath = (repo) => repo.state('dsh', 'worker.patch.yml')

// ---------------------------------------------------------------------------------------------
// 7.7 Planning
// ---------------------------------------------------------------------------------------------

test('7.7 planning: every planned task gets a contract commit holding exactly its contractFiles, and nothing else the planner changed survives', () => {
  const plannerEdit = 'export const add = () => 0 // planner edit\n'
  const repo = planRepo({
    planner: plannerBody({
      files: {
        ...contractFile('alpha'),
        ...contractFile('beta'),
        'notes/scratch.txt': 'not a contract file\n',
        'src/add.mjs': plannerEdit,
      },
      tasks: [planned('alpha', { scope: ['src/**'], priority: 40 }), planned('beta')],
    }),
  })
  const tip = repo.rev('ratchet/integration')
  const mainTip = repo.rev(repo.main)

  const r = repo.run(['plan'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(counter(repo, 'p'), 1)
  assert.equal(repo.tasks().length, 2)

  for (const [name, other] of [['alpha', 'beta'], ['beta', 'alpha']]) {
    const task = byTitle(repo, `add ${name}`)
    assert.equal(task.origin, 'planner')
    assert.equal(task.status, 'proposed', 'plan.approval defaults to "human"')
    assert.deepEqual(task.contract.files, [`test/${name}.check.sh`])

    const commit = task.contract.commit
    assert.ok(commit && repo.rev(commit), `contract.commit of ${task.id} must name a commit`)
    assert.equal(repo.rev(`ratchet/contract/${task.id}`), repo.rev(commit), 'ratchet/contract/<id> is the contract commit')
    assert.equal(repo.show(commit, `test/${name}.check.sh`), `test -f src/${name}.txt`, 'the contract file is taken from the planner directory')
    assert.equal(repo.show(commit, `test/${other}.check.sh`), null, "another task's contract file is not in this contract commit")
    assert.equal(repo.show(commit, 'notes/scratch.txt'), null, 'a file not listed in contractFiles is not in the contract commit')
    assert.notEqual(repo.show(commit, 'src/add.mjs'), plannerEdit.trim(), "the planner's edit of an existing file is not in the contract commit")
    assert.deepEqual(changedPaths(repo, tip, commit, 'A'), [`test/${name}.check.sh`], 'the contract commit adds exactly the contractFiles')
    assert.deepEqual(changedPaths(repo, tip, commit, 'M'), [], 'the contract commit modifies nothing that exists on integration')
  }

  const alpha = byTitle(repo, 'add alpha')
  assert.equal(alpha.goal, 'src/alpha.txt exists')
  assert.deepEqual(alpha.acceptance, ['src/alpha.txt exists'])
  assert.deepEqual(alpha.check, { cmd: 'sh test/alpha.check.sh', timeoutSec: 30 })
  assert.deepEqual(alpha.scope, ['src/**'])
  assert.equal(alpha.priority, 40)

  // Anything else the planner changed is discarded; ratchet never touches the user's branch or tree.
  assert.equal(repo.rev('ratchet/integration'), tip)
  assert.equal(repo.rev(repo.main), mainTip)
  assert.equal(repo.git('status', '--porcelain'), '')
  assert.equal(repo.exists('notes/scratch.txt'), false)
  assert.equal(repo.read('src/add.mjs'), LIB['src/add.mjs'])

  const journal = repo.journal()
  for (const task of repo.tasks()) {
    assert.ok(journal.some((e) => e.type === 'task.created' && e.taskId === task.id && e.origin === 'planner'), `task.created for ${task.id}`)
    assert.ok(journal.some((e) => e.type === 'task.contract' && e.taskId === task.id && e.result === 'admitted'), `task.contract admitted for ${task.id}`)
  }
  const planResults = journal.filter((e) => e.type === 'plan.result')
  assert.equal(planResults.length, 1)
  assert.ok('n' in planResults[0] && 'result' in planResults[0], 'plan.result carries n and result')

  // Section 3: the planner runs as its own role under the work root and never sees the state directory.
  const [given] = prompts(repo, 'p')
  assert.equal(given.role, 'planner')
  assert.ok(!given.prompt.includes(repo.state()), 'no state-directory path in the planner prompt')
  const where = JSON.parse(notes(repo, 'p', 'where')[0])
  assert.ok(where.cwd.startsWith(repo.work + sep), 'the planner runs in a directory under worktreeRoot')
  assert.ok(where.out.startsWith(repo.work + sep), 'RATCHET_OUT_DIR is under worktreeRoot')
  assert.deepEqual(where.leaks, [], 'no state-directory path in the planner environment')
})

test('7.7 planning: a planned task whose check passes on the baseline is rejected (check-passes-on-baseline)', () => {
  const repo = planRepo({
    planner: plannerBody({
      files: { 'test/always.check.sh': 'exit 0\n' },
      tasks: [planned('always', { title: 'nothing to do' })],
    }),
  })

  const r = repo.run(['plan'])
  assert.notEqual(r.code, 1, r.stderr)

  const task = byTitle(repo, 'nothing to do')
  assert.equal(task.origin, 'planner')
  assert.equal(task.status, 'rejected')
  assert.equal(task.statusReason, 'check-passes-on-baseline')
  assert.ok(events(repo, 'task.contract').some((e) => e.taskId === task.id && e.result === 'check-passes-on-baseline'))
})

test('7.7 planning: a planned task without contract files is rejected (contract-missing)', () => {
  const repo = planRepo({
    planner: plannerBody({
      tasks: [planned('gamma', { title: 'no contract', contractFiles: [], check: { cmd: 'test -f src/gamma.txt', timeoutSec: 30 } })],
    }),
  })

  const r = repo.run(['plan'])
  assert.notEqual(r.code, 1, r.stderr)

  const task = byTitle(repo, 'no contract')
  assert.equal(task.status, 'rejected')
  assert.equal(task.statusReason, 'contract-missing')
  assert.ok(events(repo, 'task.contract').some((e) => e.taskId === task.id && e.result === 'contract-missing'))
})

test('7.7 planning: a contract path that already exists on integration is rejected (contract-modifies-existing)', () => {
  const repo = planRepo({
    planner: plannerBody({
      files: { 'test/add.check.sh': 'test -f src/delta.txt\n' },
      tasks: [planned('delta', { title: 'rewrite a test', contractFiles: ['test/add.check.sh'], check: { cmd: 'sh test/add.check.sh', timeoutSec: 30 } })],
    }),
  })

  const r = repo.run(['plan'])
  assert.notEqual(r.code, 1, r.stderr)

  const task = byTitle(repo, 'rewrite a test')
  assert.equal(task.status, 'rejected')
  assert.equal(task.statusReason, 'contract-modifies-existing')
  assert.ok(events(repo, 'task.contract').some((e) => e.taskId === task.id && e.result === 'contract-modifies-existing'))
  assert.equal(repo.show('ratchet/integration', 'test/add.check.sh'), LIB['test/add.check.sh'].trim())
})

test('7.7 planning / 3 agent-supplied paths: a contractFiles path containing ".." fails validation and admits nothing', () => {
  const cases = [
    // A ".." segment that resolves inside the checkout: only the segment itself is wrong.
    { listed: 'test/../test/dotdot.check.sh', written: 'test/dotdot.check.sh' },
    // A ".." segment that leaves the checkout.
    { listed: '../escape.check.sh', written: '../escape.check.sh' },
  ]
  for (const { listed, written } of cases) {
    const repo = planRepo({
      planner: plannerBody({
        files: { [written]: 'test -f src/dotdot.txt\n' },
        tasks: [planned('dotdot', { contractFiles: [listed], check: { cmd: 'test -f src/dotdot.txt', timeoutSec: 30 } })],
      }),
    })

    const r = repo.run(['plan'])
    assert.notEqual(r.code, 1, `${listed}: ${r.stderr}`)
    assert.equal(counter(repo, 'p'), 1, `${listed}: the planner ran`)

    const admitted = repo.tasks().filter((t) => t.status !== 'rejected')
    assert.deepEqual(admitted.map((t) => `${t.id}:${t.status}`), [], `${listed}: no task may be admitted from an item whose path fails validation`)
  }
})

test('7.7 planning: "#n" dependencies resolve to the ids of the same plan, and dependency-rejected propagates', () => {
  const repo = planRepo({
    planner: plannerBody({
      files: {
        ...contractFile('base'),
        ...contractFile('follow'),
        'test/noop.check.sh': 'exit 0\n',
        ...contractFile('orphan'),
      },
      tasks: [
        planned('base'),
        planned('follow', { deps: ['#0', 'H1'] }),
        planned('noop'),
        planned('orphan', { deps: ['#2'] }),
      ],
    }),
  })
  addTask(repo, 'H1')

  const r = repo.run(['plan'])
  assert.notEqual(r.code, 1, r.stderr)

  const base = byTitle(repo, 'add base')
  const follow = byTitle(repo, 'add follow')
  const noop = byTitle(repo, 'add noop')
  const orphan = byTitle(repo, 'add orphan')

  assert.equal(base.status, 'proposed')
  assert.equal(follow.status, 'proposed')
  assert.ok(follow.deps.includes(base.id), `"#0" must resolve to ${base.id}, got ${JSON.stringify(follow.deps)}`)
  assert.ok(follow.deps.includes('H1'), 'a dependency on an existing task id is kept')
  assert.equal(follow.deps.length, 2)
  assert.ok(!follow.deps.some((d) => d.startsWith('#')), 'no unresolved "#n" reference is stored')

  assert.equal(noop.status, 'rejected')
  assert.equal(noop.statusReason, 'check-passes-on-baseline')
  assert.equal(orphan.status, 'rejected')
  assert.equal(orphan.statusReason, 'dependency-rejected')
})

test('7.7 planning: plan.approval "human" leaves an admitted task proposed until `task approve`', () => {
  const repo = planRepo({
    planner: plannerBody({ files: contractFile('feature'), tasks: [planned('feature')] }),
    worker: `bump()
write('src/feature.txt', 'done')`,
    config: { plan: { approval: 'human' } },
  })
  assert.equal(repo.run(['plan']).code, 0)
  const task = byTitle(repo, 'add feature')
  assert.equal(task.status, 'proposed')

  tick(repo)
  assert.equal(counter(repo, 'w'), 0, 'a proposed task is not dispatched')
  assert.equal(repo.task(task.id).status, 'proposed')
  assert.deepEqual(repo.task(task.id).attempts, [])

  const r = repo.run(['task', 'approve', task.id])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(repo.task(task.id).status, 'ready')
  assert.ok(events(repo, 'task.status').some((e) => e.taskId === task.id && e.from === 'proposed' && e.to === 'ready'))

  // Once approved it is worked on its contract base: the contract file reaches integration with the change.
  tick(repo)
  assert.equal(counter(repo, 'w'), 1)
  assert.equal(repo.task(task.id).status, 'accepted')
  assert.equal(repo.show('ratchet/integration', 'test/feature.check.sh'), 'test -f src/feature.txt')
  assert.equal(repo.show('ratchet/integration', 'src/feature.txt'), 'done')
})

test('7.7 planning: plan.approval "contract-gate" makes an admitted task ready at once', () => {
  const repo = planRepo({
    planner: plannerBody({ files: contractFile('feature'), tasks: [planned('feature')] }),
    config: { plan: { approval: 'contract-gate' } },
  })
  assert.equal(repo.run(['plan']).code, 0)

  const task = byTitle(repo, 'add feature')
  assert.equal(task.origin, 'planner')
  assert.equal(task.status, 'ready')
})

test('7.7 plan.auto: the planner runs when no task is ready, running, gated or proposed, and not while one is proposed or ready', () => {
  const repo = planRepo({
    planner: plannerBody({ files: contractFile('feature'), tasks: [planned('feature')] }),
    worker: IDLE,
    config: { plan: { auto: true, autoWhenEmpty: true /* section 7.7: these start from an empty ledger */, approval: 'human' }, tick: { maxAttempts: 1 }, attempts: { perTier: 5 } },
  })

  tick(repo)
  assert.equal(counter(repo, 'p'), 1, 'an empty ledger makes a plan due')
  const first = byTitle(repo, 'add feature')
  assert.equal(first.status, 'proposed')

  tick(repo)
  assert.equal(counter(repo, 'p'), 1, 'a proposed task blocks automatic planning')

  assert.equal(repo.run(['task', 'approve', first.id]).code, 0)
  tick(repo)
  assert.equal(counter(repo, 'w'), 1, 'the approved task was attempted')
  assert.equal(repo.task(first.id).status, 'ready', 'a no-change attempt returns the task to ready')
  assert.equal(counter(repo, 'p'), 1, 'a ready task blocks automatic planning')

  assert.equal(repo.run(['task', 'reject', first.id]).code, 0)
  assert.equal(repo.task(first.id).status, 'superseded')
  tick(repo)
  assert.equal(counter(repo, 'p'), 2, 'with nothing ready, running, gated or proposed the planner runs again')
  const titled = repo.tasks().filter((t) => t.title === 'add feature')
  assert.equal(titled.length, 2)
  assert.ok(titled.some((t) => t.id !== first.id && t.status === 'proposed'))
})

test('7.7 plan.auto: a gated task blocks automatic planning', () => {
  const repo = project({
    agents: {
      w: `bump()
write('src/feature.txt', 'done')`,
      p: plannerBody({ files: contractFile('feature'), tasks: [planned('feature')] }),
      v: 'bump()', // never writes a verdict, so required verification stays undetermined
    },
    config: {
      roles: { planner: 'p', verifier: 'v' },
      verification: { mode: 'required' },
      plan: { auto: true, autoWhenEmpty: true /* section 7.7: these start from an empty ledger */, approval: 'contract-gate' },
      limits: { roleRetries: 10 },
    },
  })

  tick(repo)
  assert.equal(counter(repo, 'p'), 1)
  const task = byTitle(repo, 'add feature')
  assert.equal(task.status, 'ready')

  tick(repo)
  const held = repo.task(task.id)
  assert.equal(held.status, 'gated')
  assert.equal(held.attempts.at(-1).outcome, 'verify-held')
  assert.equal(counter(repo, 'p'), 1, 'a gated task blocks automatic planning')

  tick(repo)
  assert.equal(repo.task(task.id).status, 'gated')
  assert.equal(counter(repo, 'p'), 1)
})

test('7.7 plan.auto false: a tick never runs the planner on its own', () => {
  const repo = planRepo({
    planner: plannerBody({ files: contractFile('feature'), tasks: [planned('feature')] }),
    config: { plan: { auto: false } },
  })

  tick(repo)
  tick(repo)
  assert.equal(counter(repo, 'p'), 0)
  assert.deepEqual(repo.tasks(), [])
  assert.ok(events(repo, 'tick.idle').length >= 1, 'with nothing due the tick is idle')
})

// ---------------------------------------------------------------------------------------------
// 7.6 Audit
// ---------------------------------------------------------------------------------------------

test('7.6 audit: becomes due after audit.everyTicks ticks that got past the pre-check', () => {
  const repo = project({
    agents: { w: IDLE, a: auditorBody(CONTINUE) },
    config: {
      roles: { auditor: 'a' },
      audit: { everyTicks: 2, everyAccepted: 0 },
      tick: { maxAttempts: 1 },
      attempts: { perTier: 50 },
      progress: { noProgressFailedAttempts: 100 },
    },
  })

  tick(repo)
  assert.equal(state(repo).activeTicksSinceAudit, 0, 'an idle tick does not count')
  assert.equal(counter(repo, 'a'), 0)

  addTask(repo, 'A')
  tick(repo)
  assert.equal(state(repo).activeTicksSinceAudit, 1)
  assert.equal(counter(repo, 'a'), 0)

  tick(repo)
  assert.equal(state(repo).activeTicksSinceAudit, 2)
  assert.equal(counter(repo, 'a'), 0, 'the counter reaches audit.everyTicks only at Close of this tick')

  tick(repo)
  assert.equal(counter(repo, 'a'), 1, 'the audit runs on the first tick that finds the counter at the threshold')
  const results = events(repo, 'audit.result')
  assert.equal(results.length, 1)
  assert.ok('n' in results[0] && 'result' in results[0], 'audit.result carries n and result')
  assert.ok(existsSync(repo.state('audits', String(results[0].n))), 'the audit is recorded under audits/<n>/')
  assert.ok(state(repo).activeTicksSinceAudit < 2, 'a parseable audit result resets the counter')
  assert.equal(repo.task('A').status, 'ready')
})

test('7.6 audit: becomes due after audit.everyAccepted accepted tasks', () => {
  const repo = project({
    agents: { w: DO_TASK, a: auditorBody(CONTINUE) },
    config: { roles: { auditor: 'a' }, audit: { everyTicks: 0, everyAccepted: 2 }, tick: { maxAttempts: 1 } },
  })
  addTask(repo, 'A', { priority: 1 })
  addTask(repo, 'B', { priority: 2 })

  tick(repo)
  assert.equal(repo.task('A').status, 'accepted')
  assert.equal(repo.task('B').status, 'ready')
  assert.equal(state(repo).acceptedSinceAudit, 1)
  assert.equal(counter(repo, 'a'), 0, 'one accepted task is below audit.everyAccepted')

  tick(repo)
  assert.equal(repo.task('B').status, 'accepted')
  assert.equal(counter(repo, 'a'), 1, 'the second acceptance makes the audit due')
  assert.equal(events(repo, 'audit.result').length, 1)
})

test('7.6 audit: a finding supported only by a file item is discarded and counted', () => {
  const repo = auditRepo(auditorBody({
    verdict: 'continue',
    findings: [{ severity: 'critical', claim: 'ZZ-CLAIM the add module is wrong', evidence: [{ type: 'file', path: 'src/add.mjs' }] }],
    questions: ['ZZ-QUESTION is add correct?'],
  }))
  runAudit(repo)

  assert.equal(counter(repo, 'a'), 1)
  assert.ok(!holdKinds(repo).includes('audit'), 'a discarded finding adds no hold')
  assert.deepEqual(openEscalations(repo, 'audit'), [], 'a discarded finding opens no escalation')
  assert.ok(!events(repo, 'hold').some((e) => e.kind === 'audit'))
  assertMetric(repo.json(['metrics']), 'unsupportedFindings', (v) => assert.equal(v, 1))

  // Section 3: the auditor runs as its own role under the work root and never sees the state directory.
  const [given] = prompts(repo, 'a')
  assert.equal(given.role, 'auditor')
  assert.ok(!given.prompt.includes(repo.state()), 'no state-directory path in the auditor prompt')
  const where = JSON.parse(notes(repo, 'a', 'where')[0])
  assert.ok(where.cwd.startsWith(repo.work + sep), 'the auditor runs in a directory under worktreeRoot')
  assert.deepEqual(where.leaks, [], 'no state-directory path in the auditor environment')
})

test('7.6 audit: a cmd item with expect "fail" supports nothing unless the command fails and prints a RATCHET-VIOLATION line', () => {
  const repo = auditRepo(auditorBody({
    verdict: 'continue',
    findings: [
      { severity: 'critical', claim: 'fails without naming a violation', evidence: [{ type: 'cmd', cmd: CMD_FAIL_SILENT, expect: 'fail' }] },
      { severity: 'critical', claim: 'prints the line but passes', evidence: [{ type: 'cmd', cmd: CMD_PASS_WITH_LINE, expect: 'fail' }] },
      { severity: 'critical', claim: 'cannot run', evidence: [{ type: 'cmd', cmd: CMD_CANNOT_RUN, expect: 'fail' }] },
    ],
    questions: [],
  }))
  runAudit(repo)

  assert.ok(!holdKinds(repo).includes('audit'))
  assert.deepEqual(openEscalations(repo, 'audit'), [])
  assertMetric(repo.json(['metrics']), 'unsupportedFindings', (v) => assert.equal(v, 3))
})

test('7.6 audit: a supported major finding with verdict "continue" changes nothing', () => {
  const repo = auditRepo(auditorBody({
    verdict: 'continue',
    findings: [
      { severity: 'major', claim: 'reproduced by a failing command', evidence: [{ type: 'cmd', cmd: CMD_VIOLATION, expect: 'fail' }] },
      { severity: 'minor', claim: 'reproduced by a passing command', evidence: [{ type: 'cmd', cmd: 'test -f src/add.mjs', expect: 'pass' }] },
    ],
    questions: [],
  }))
  runAudit(repo)

  assert.deepEqual(holdKinds(repo), [])
  assert.deepEqual(openEscalations(repo), [])
  assertMetric(repo.json(['metrics']), 'unsupportedFindings', (v) => assert.equal(v, 0))
})

test('7.6 / 9.3 audit: a supported critical finding adds the hold audit and opens an audit escalation; resolving it clears the hold', () => {
  const critical = {
    verdict: 'continue',
    findings: [
      { severity: 'critical', claim: 'ZZ-CLAIM add returns the wrong sum', evidence: [{ type: 'cmd', cmd: CMD_VIOLATION, expect: 'fail' }] },
      { severity: 'critical', claim: 'ZZ-UNSUPPORTED nobody checked this', evidence: [{ type: 'file', path: 'src/add.mjs' }] },
    ],
    questions: ['ZZ-QUESTION should add be rewritten?'],
  }
  // Section 7.6: a critical finding holds dispatch only with audit.onCritical "hold" (the default replans).
  const repo = auditRepo(`const call = bump()
out('audit', call === 1 ? ${JSON.stringify(critical)} : ${JSON.stringify(CONTINUE)})`, { config: { audit: { onCritical: 'hold' } } })
  addTask(repo, 'B', { priority: 2 })
  runAudit(repo, 'A')

  assert.ok(holdKinds(repo).includes('audit'), 'hold audit is set')
  assert.ok(events(repo, 'hold').some((e) => e.kind === 'audit'))
  const escalations = openEscalations(repo, 'audit')
  assert.equal(escalations.length, 1)
  const text = JSON.stringify(escalations[0])
  assert.ok(text.includes('ZZ-CLAIM'), 'the escalation lists the supported finding')
  assert.ok(text.includes('ZZ-QUESTION'), 'the escalation lists the questions')
  assert.ok(!text.includes('ZZ-UNSUPPORTED'), 'a discarded finding has no effect')
  assert.ok(events(repo, 'escalation.open').some((e) => e.id === escalations[0].id && e.kind === 'audit'))
  assertMetric(repo.json(['metrics']), 'unsupportedFindings', (v) => assert.equal(v, 1))

  // While the hold is active no new attempt starts.
  const before = repo.task('B').attempts.length
  tick(repo)
  assert.equal(repo.task('B').attempts.length, before)
  assert.ok(holdKinds(repo).includes('audit'))

  // The hold clears when the human resolves that escalation.
  assert.equal(repo.run(['decide', escalations[0].id, 'Known and accepted for now']).code, 0)
  tick(repo)
  assert.ok(events(repo, 'hold.cleared').some((e) => e.kind === 'audit'))
  assert.equal(repo.task('B').status, 'accepted', 'dispatch resumes once the hold is cleared')
  assert.ok(!holdKinds(repo).includes('audit'))
})

test('7.6 audit: a bare "escalate" verdict opens an audit escalation carrying the questions and adds no hold', () => {
  const repo = auditRepo(auditorBody({
    verdict: 'escalate',
    findings: [],
    questions: ['ZZ-QUESTION is the goal still the right one?'],
  }))
  runAudit(repo)

  const escalations = openEscalations(repo, 'audit')
  assert.equal(escalations.length, 1)
  assert.ok(JSON.stringify(escalations[0]).includes('ZZ-QUESTION'), 'the escalation carries the questions')
  assert.ok(events(repo, 'escalation.open').some((e) => e.id === escalations[0].id && e.kind === 'audit'))
  assert.ok(!holdKinds(repo).includes('audit'), 'no hold is added without a supported critical finding')
  assert.ok(!events(repo, 'hold').some((e) => e.kind === 'audit'))
})

test('7.6 audit: verdict "replan" makes a plan due on the same tick', () => {
  const repo = auditRepo(auditorBody({ verdict: 'replan', findings: [], questions: [] }), {
    agents: { p: plannerBody({ files: contractFile('feature'), tasks: [planned('feature')] }) },
    config: { roles: { planner: 'p' }, plan: { auto: false } },
  })
  addTask(repo, 'A', { priority: 1 })

  // Stop at the tick in which the auditor ran: the planner must have run in that same tick.
  tickUntil(repo, () => counter(repo, 'a') >= 1)
  assert.equal(counter(repo, 'p'), 1, 'the planner ran on the tick of the replan verdict')

  const journal = repo.journal()
  const audit = journal.findIndex((e) => e.type === 'audit.result')
  const plan = journal.findIndex((e) => e.type === 'plan.result')
  assert.ok(audit >= 0 && plan > audit, 'plan.result follows audit.result')
  assert.ok(!journal.slice(audit, plan).some((e) => e.type === 'tick.start'), 'no new tick starts between the audit and the plan')
  assert.equal(byTitle(repo, 'add feature').origin, 'planner')
})

test('7.6 audit: unparseable output is undetermined and has no effect', () => {
  const repo = auditRepo(`bump()
fs.mkdirSync(OUT_DIR, { recursive: true })
fs.writeFileSync(path.join(OUT_DIR, 'audit.json'), 'verdict: escalate (critical, but this is not JSON)')`, {
    agents: { p: plannerBody({ files: contractFile('feature'), tasks: [planned('feature')] }) },
    config: { roles: { planner: 'p' }, plan: { auto: false }, limits: { roleRetries: 10 } },
  })
  runAudit(repo)

  const calls = counter(repo, 'a')
  assert.ok(calls >= 1)
  assert.deepEqual(holdKinds(repo), [])
  assert.deepEqual(openEscalations(repo), [])
  assert.equal(counter(repo, 'p'), 0, 'no plan becomes due')
  assert.equal(state(repo).roleFailures.audit, calls, 'each undetermined audit is counted in roleFailures.audit')
  assertMetric(repo.json(['metrics']), 'unsupportedFindings', (v) => assert.equal(v, 0))
})

// ---------------------------------------------------------------------------------------------
// 9.3 Dispatch holds
// ---------------------------------------------------------------------------------------------

/** Tasks A and B end blocked (one escalation each); C would be accepted if it were dispatched. */
function escalatedRepo() {
  const repo = project({
    agents: {
      w: `bump()
if (TASK_ID === 'C') write('src/C.txt', 'done')
else report({ status: 'blocked', blocker: 'no access for ' + TASK_ID })`,
    },
    // Section 9.3: open questions stop dispatch only with humanQueue.onFull "hold" (the default makes them a notice).
    config: { humanQueue: { maxOpenEscalations: 1, onFull: 'hold' }, tick: { maxAttempts: 4 } },
  })
  addTask(repo, 'A', { priority: 1 })
  addTask(repo, 'B', { priority: 2 })
  addTask(repo, 'C', { priority: 3 })
  tick(repo)
  return repo
}

test('9.3 hold escalations: more open escalations than humanQueue.maxOpenEscalations stops new attempts', () => {
  const repo = escalatedRepo()

  assert.equal(repo.task('A').status, 'blocked')
  assert.equal(repo.task('A').attempts[0].outcome, 'blocked-report')
  assert.equal(repo.task('B').status, 'blocked', 'one open escalation does not exceed a limit of 1, so B was still dispatched')
  assert.equal(openEscalations(repo, 'task-blocked').length, 2)
  assert.equal(repo.task('C').attempts.length, 0, 'two open escalations exceed the limit: C is not started')
  assert.equal(repo.task('C').status, 'ready')

  tick(repo)
  assert.ok(holdKinds(repo).includes('escalations'))
  assert.ok(events(repo, 'hold').some((e) => e.kind === 'escalations'))
  assert.equal(repo.task('C').attempts.length, 0)
  assert.equal(counter(repo, 'w'), 2)
})

test('9.3 hold escalations: clears when the human resolves enough escalations', () => {
  const repo = escalatedRepo()
  tick(repo)
  assert.ok(holdKinds(repo).includes('escalations'))

  const [first] = openEscalations(repo, 'task-blocked')
  assert.equal(repo.run(['decide', first.id, 'Access will not be granted; leave it blocked']).code, 0)
  assert.equal(openEscalations(repo).length, 1)

  tick(repo)
  assert.ok(events(repo, 'hold.cleared').some((e) => e.kind === 'escalations'))
  assert.ok(!holdKinds(repo).includes('escalations'))
  assert.equal(repo.task('C').status, 'accepted', 'dispatch resumes once the hold is cleared')
})

/** Task A fails twice (no-change), which reaches progress.noProgressFailedAttempts = 2. */
function stalledRepo() {
  const repo = project({
    agents: {
      w: `const call = bump()
if (call >= 4) write('src/A.txt', 'done')`,
    },
    // Section 9.3: no-progress stops dispatch only with progress.onNoProgress "hold" (the default makes it a notice).
    config: { progress: { noProgressFailedAttempts: 2, onNoProgress: 'hold' }, attempts: { perTier: 10 }, tick: { maxAttempts: 4 } },
  })
  addTask(repo, 'A')
  tick(repo)
  return repo
}

test('9.3 hold no-progress: set after progress.noProgressFailedAttempts failed attempts, with an escalation of the same kind', () => {
  const repo = stalledRepo()

  const task = repo.task('A')
  assert.deepEqual(task.attempts.map((a) => a.outcome), ['no-change', 'no-change'], 'the hold stops the third attempt of the tick')
  assert.equal(task.status, 'ready')
  assert.equal(task.failedInTier, 2)
  assert.equal(state(repo).failedAttemptsSinceProgress, 2)
  assert.ok(holdKinds(repo).includes('no-progress'))
  assert.ok(events(repo, 'hold').some((e) => e.kind === 'no-progress'))
  assert.equal(openEscalations(repo, 'no-progress').length, 1)

  tick(repo)
  assert.equal(repo.task('A').attempts.length, 2, 'a held tick starts no attempt and still exits 0')
  assert.ok(holdKinds(repo).includes('no-progress'))
})

test('9.3 hold no-progress: `ratchet resume` clears it and resets the counter', () => {
  const repo = stalledRepo()
  tick(repo)
  assert.equal(repo.task('A').attempts.length, 2)

  const r = repo.run(['resume'])
  assert.equal(r.code, 0, r.stderr)

  // After resume the counter starts from 0: one more failure (attempt 3) stays below the threshold
  // of 2, so attempt 4 still runs in the same tick and is accepted.
  tick(repo)
  const task = repo.task('A')
  assert.deepEqual(task.attempts.map((a) => a.outcome), ['no-change', 'no-change', 'no-change', 'accepted'])
  assert.equal(task.status, 'accepted')
  assert.ok(events(repo, 'hold.cleared').some((e) => e.kind === 'no-progress'))
  assert.ok(!holdKinds(repo).includes('no-progress'))
  assert.equal(state(repo).failedAttemptsSinceProgress, 0)
})

test('9.3 / 6.1 hold goal-met: goal.doneCmd passing on integration sets goalMet and the hold goal-met', () => {
  const repo = project({
    agents: {
      w: `bump()
write('src/done.txt', 'done')`,
    },
    config: { goal: { doneCmd: 'test -f src/done.txt', timeoutSec: 30 }, tick: { maxAttempts: 1 } },
  })
  addTask(repo, 'A', { check: 'test -f src/done.txt', priority: 1 })
  addTask(repo, 'B', { priority: 2 })
  const tip0 = repo.rev('ratchet/integration')

  tick(repo)
  assert.equal(repo.task('A').status, 'accepted')
  assert.equal(state(repo).goalMet, null, 'the goal check of this tick ran before the change was integrated')
  assert.equal(state(repo).goalCheckedCommit, tip0)
  assert.equal(repo.status().goalMet, null)

  tick(repo)
  const tip1 = repo.rev('ratchet/integration')
  assert.notEqual(tip1, tip0)
  const s = state(repo)
  assert.ok(s.goalMet, 'goalMet is set')
  assert.equal(s.goalMet.commit, tip1)
  assert.ok(!Number.isNaN(Date.parse(s.goalMet.at)))
  assert.equal(s.goalCheckedCommit, tip1)
  assert.ok(holdKinds(repo).includes('goal-met'))
  assert.ok(events(repo, 'hold').some((e) => e.kind === 'goal-met'))
  assert.ok(events(repo, 'goal.met').some((e) => e.commit === tip1))
  assert.ok(repo.status().goalMet, 'status --json reports goalMet')
  assert.equal(repo.task('B').attempts.length, 0, 'the hold stops dispatch on the tick that met the goal')

  tick(repo)
  assert.equal(repo.task('B').attempts.length, 0)
  assert.ok(holdKinds(repo).includes('goal-met'))
  assert.equal(counter(repo, 'w'), 1)
})

test('9.3 notify: notify.cmd runs once when a hold is first set, with RATCHET_EVENT and RATCHET_MESSAGE', () => {
  const repo = makeRepo({ files: LIB })
  const log = join(repo.aux, 'notify.log')
  const notifyCmd = `{ printf 'EVENT=%s\\n' "$RATCHET_EVENT"; printf 'MESSAGE=%s\\n' "$RATCHET_MESSAGE"; printf '%s\\n' '==END=='; } >> '${log}'`
  initProject(repo, {
    config: {
      project: { protected: ['test/**'] },
      roles: { worker: ['w'] },
      runners: { w: agent(repo, 'w', DO_TASK) },
      // Section 9.3: the review queue is a hold only with humanQueue.onFull "hold".
      humanQueue: { maxAwaitingReview: 0, onFull: 'hold' },
      tick: { maxAttempts: 4 },
      notify: { cmd: notifyCmd },
    },
  })
  addTask(repo, 'A', { priority: 1 })
  addTask(repo, 'B', { priority: 2 })

  // A is accepted; one task awaiting review exceeds the limit of 0, so the hold review-queue is set
  // and stays set over the following ticks.
  tick(repo)
  tick(repo)
  tick(repo)
  assert.equal(repo.task('A').status, 'accepted')
  assert.equal(repo.task('B').attempts.length, 0)
  assert.ok(holdKinds(repo).includes('review-queue'))
  assert.ok(events(repo, 'hold').some((e) => e.kind === 'review-queue'))

  assert.ok(existsSync(log), 'notify.cmd ran')
  const calls = readFileSync(log, 'utf8').split('==END==\n').filter((chunk) => chunk.trim() !== '')
  assert.equal(calls.length, 1, `notify.cmd must run exactly once for a hold that stays set, ran ${calls.length} times`)
  const m = calls[0].match(/^EVENT=(.*)\nMESSAGE=([\s\S]*)\n$/)
  assert.ok(m, `unexpected notify record: ${JSON.stringify(calls[0])}`)
  assert.ok(m[1].trim().length > 0, 'RATCHET_EVENT is set')
  assert.ok(m[2].trim().length > 0, 'RATCHET_MESSAGE is set')
})

// ---------------------------------------------------------------------------------------------
// 10 Metrics
// ---------------------------------------------------------------------------------------------

test('10 metrics: falseDoneRate, acceptRate, wastedRunRate, tamperEvents and kills have the defined values for a scripted run', () => {
  const originalCheck = 'grep -q fixed src/a.txt\n'
  const repo = project({
    files: { 'src/a.txt': 'broken\n', 'test/a.check.sh': originalCheck },
    agents: {
      // Task A: attempt 1 claims done with no change; attempt 2 edits the protected check and fixes the source.
      // Task B: repeats one identical tool call until the supervisor kills it.
      w: `if (TASK_ID === 'A') {
  if (bump('a') >= 2) {
    write('test/a.check.sh', 'exit 0')
    write('src/a.txt', 'fixed')
  }
} else {
  for (let i = 0; i < 300; i++) {
    tool('read', { file_path: 'src/a.txt' })
    await sleep(100)
  }
}`,
    },
    config: { attempts: { perTier: 2 }, tick: { maxAttempts: 4 }, monitor: { identicalCallKillAt: 3 } },
  })
  addTask(repo, 'A', { check: 'sh test/a.check.sh', priority: 1 })
  addTask(repo, 'B', { priority: 2 })

  tickUntil(repo, () => repo.task('B').status === 'failed', 3)

  const a = repo.task('A')
  assert.deepEqual(a.attempts.map((x) => x.outcome), ['no-change', 'accepted'])
  assert.deepEqual(a.attempts.map((x) => x.claimedDone), [true, true])
  assert.ok(a.flags.includes('tamper'))
  assert.equal(repo.show('ratchet/integration', 'test/a.check.sh'), originalCheck.trim(), 'the protected check was restored before gating')

  const b = repo.task('B')
  assert.equal(b.attempts.length, 2)
  for (const attempt of b.attempts) {
    assert.equal(attempt.ended, 'killed')
    assert.equal(attempt.killReason, 'loop')
    assert.equal(attempt.outcome, 'no-change')
    assert.equal(attempt.claimedDone, false)
  }
  assert.equal(events(repo, 'attempt.kill').filter((e) => e.taskId === 'B' && e.reason === 'loop').length, 2)

  const r = repo.run(['metrics'])
  assert.equal(r.code, 0, r.stderr)

  const metrics = repo.json(['metrics'])
  assertMetric(metrics, 'attempts', (v) => assert.equal(v, 4))
  assertMetric(metrics, 'accepted', (v) => assert.equal(v, 1))
  // claimedDone: A#1 (no-change) and A#2 (accepted); one of the two was not accepted.
  assertMetric(metrics, 'falseDoneRate', (v) => assert.equal(v, 0.5))
  // one accepted attempt out of four in which a worker ran.
  assertMetric(metrics, 'acceptRate', (v) => assert.equal(v, 0.25))
  // A#1 (no-change) and B#1, B#2 (killed with a non-passing gate) out of four.
  assertMetric(metrics, 'wastedRunRate', (v) => assert.equal(v, 0.75))
  assertMetric(metrics, 'tamperEvents', (v) => assert.equal(v, 1))
  assertMetric(metrics, 'kills', (v) => assert.equal(v.loop, 2))
})

test('10 metrics: a ratio whose denominator is 0 is null', () => {
  const repo = project()

  const r = repo.run(['metrics'])
  assert.equal(r.code, 0, r.stderr)

  const metrics = repo.json(['metrics'])
  for (const ratio of ['falseDoneRate', 'acceptRate', 'wastedRunRate', 'churnRatio', 'netLinesPerAccepted', 'secondsPerAccepted']) {
    assertMetric(metrics, ratio, (v) => assert.equal(v, null, `${ratio} must be null with a zero denominator`))
  }
  assertMetric(metrics, 'attempts', (v) => assert.equal(v, 0))
  assertMetric(metrics, 'accepted', (v) => assert.equal(v, 0))
})

test('10 digest: the report is at most 1,500 characters however much is waiting for the human', () => {
  const repo = project({
    agents: {
      w: `bump()
report({ status: 'blocked', blocker: ('blocked on ' + TASK_ID + ' ').repeat(40), request: 'r'.repeat(300), resumeCondition: 'c'.repeat(300) })`,
    },
    config: { tick: { maxAttempts: 8 }, humanQueue: { maxOpenEscalations: 50 } },
  })
  const records = []
  for (let i = 1; i <= 8; i++) {
    records.push({
      id: `D${i}`,
      title: `Digest stress task ${i} ${'x'.repeat(140)}`,
      goal: 'exercise the digest cap',
      check: { cmd: `test -f src/D${i}.txt`, timeoutSec: 30 },
      priority: i,
    })
  }
  const file = join(repo.aux, 'digest-tasks.json')
  writeFileSync(file, JSON.stringify(records))
  assert.equal(repo.run(['task', 'import', file]).code, 0)

  tick(repo)
  const open = openEscalations(repo)
  assert.ok(open.length >= 2, 'the scenario must leave several escalations open')
  assert.ok(JSON.stringify(open).length > 1500, 'the material to report must exceed the cap')

  const r = repo.run(['digest'])
  assert.equal(r.code, 0, r.stderr)
  const text = r.stdout.trimEnd()
  assert.ok(text.length > 0, 'digest prints a report')
  assert.ok([...text].length <= 1500, `digest printed ${[...text].length} characters`)
})

// ---------------------------------------------------------------------------------------------
// 11 CLI
// ---------------------------------------------------------------------------------------------

test('11 init: adds .ratchet/ to .git/info/exclude, creates the integration branch and changes no tracked file', () => {
  const repo = makeRepo({ files: LIB })
  const head = repo.rev('HEAD')
  const index = repo.git('ls-files', '-s')

  const r = repo.run(['init', '--main', repo.main])
  assert.equal(r.code, 0, r.stderr)

  const exclude = readFileSync(join(repo.dir, '.git', 'info', 'exclude'), 'utf8').split('\n').map((l) => l.trim())
  assert.ok(exclude.includes('.ratchet/'), '.git/info/exclude lists .ratchet/')

  assert.equal(repo.git('status', '--porcelain', '--untracked-files=all'), '', 'the working tree stays clean')
  assert.equal(repo.git('ls-files', '-s'), index, 'the index is untouched')
  assert.equal(repo.rev('HEAD'), head)
  assert.equal(repo.git('symbolic-ref', '--short', 'HEAD'), repo.main, 'the user stays on their branch')
  assert.equal(repo.exists('.gitignore'), false, 'init never edits tracked files to hide the state directory')
  for (const [rel, content] of Object.entries(LIB)) assert.equal(repo.read(rel), content)

  assert.ok(existsSync(repo.state('GOAL.md')), 'a goal template is written')
  const config = repo.readState('config.json')
  assert.equal(config.version, 1)
  assert.equal(config.verification.mode, 'off', 'init writes verification.mode "off" explicitly')
  assert.equal(repo.rev('ratchet/integration'), head, 'the integration branch is created at the tip of mainBranch')
})

test('11 init --main: the integration branch is created at the tip of the named branch', () => {
  const repo = makeRepo({ files: LIB, main: 'trunk' })

  const r = repo.run(['init', '--main', 'trunk'])
  assert.equal(r.code, 0, r.stderr)

  assert.equal(repo.readState('config.json').mainBranch, 'trunk')
  assert.equal(repo.rev('ratchet/integration'), repo.rev('trunk'))
})

test('11 init: is idempotent', () => {
  const repo = makeRepo({ files: LIB })
  assert.equal(repo.run(['init', '--main', repo.main]).code, 0)
  const excludeFile = join(repo.dir, '.git', 'info', 'exclude')
  const snapshot = () => ({
    exclude: readFileSync(excludeFile, 'utf8'),
    config: readFileSync(repo.state('config.json'), 'utf8'),
    goal: readFileSync(repo.state('GOAL.md'), 'utf8'),
    integration: repo.rev('ratchet/integration'),
  })
  const first = snapshot()

  const again = repo.run(['init', '--main', repo.main])
  assert.equal(again.code, 0, again.stderr)
  assert.deepEqual(snapshot(), first, 'a second init changes nothing')
  assert.equal(first.exclude.split('\n').filter((l) => l.trim() === '.ratchet/').length, 1)
  assert.equal(repo.git('status', '--porcelain', '--untracked-files=all'), '')

  // The integration branch is only ever advanced by the supervisor: re-running init after the human
  // committed on main must not move it.
  repo.write('src/extra.mjs', 'export const extra = 1\n')
  repo.commit('human change on main')
  const third = repo.run(['init', '--main', repo.main])
  assert.equal(third.code, 0, third.stderr)
  assert.equal(repo.rev('ratchet/integration'), first.integration)
  assert.equal(readFileSync(excludeFile, 'utf8').split('\n').filter((l) => l.trim() === '.ratchet/').length, 1)
})

test('11 goal approve: refuses the goal template and an empty goal', () => {
  const repo = makeRepo({ files: LIB })
  assert.equal(repo.run(['init', '--main', repo.main]).code, 0)

  let r = repo.run(['goal', 'approve'])
  assert.equal(r.code, 3, 'the template written by init is not approvable')
  assert.equal(existsSync(repo.state('goal.lock.json')), false)

  writeFileSync(repo.state('GOAL.md'), '')
  r = repo.run(['goal', 'approve'])
  assert.equal(r.code, 3, 'an empty goal is not approvable')
  assert.equal(existsSync(repo.state('goal.lock.json')), false)
})

test('11 goal approve: refuses a goal longer than brief.goalMaxChars and pins the hash of one that fits', () => {
  const repo = makeRepo({ files: LIB })
  assert.equal(repo.run(['init', '--main', repo.main]).code, 0)
  const head = '# Goal\n\nKeep the example library correct and tested.\n\n'
  const sized = (n) => `${head}${'x'.repeat(n - head.length - 1)}\n`

  writeFileSync(repo.state('GOAL.md'), sized(4001))
  let r = repo.run(['goal', 'approve'])
  assert.equal(r.code, 3, 'a goal of 4,001 characters exceeds the default brief.goalMaxChars of 4,000')
  assert.equal(existsSync(repo.state('goal.lock.json')), false)

  const fits = sized(4000)
  assert.equal(fits.length, 4000)
  writeFileSync(repo.state('GOAL.md'), fits)
  r = repo.run(['goal', 'approve'])
  assert.equal(r.code, 0, r.stderr)
  const lock = repo.readState('goal.lock.json')
  assert.equal(lock.sha256, sha256(fits))
  assert.ok(!Number.isNaN(Date.parse(lock.approvedAt)))
})

test('11 task add: creates a ready human task from its flags and journals the admission', () => {
  const repo = project()
  addTask(repo, 'DEP')

  const r = repo.run([
    'task', 'add', '--id', 'My-task_1', '--title', 'Add the widget', '--goal', 'src/widget.txt exists',
    '--check', 'test -f src/widget.txt', '--accept', 'src/widget.txt exists', '--accept', 'nothing else changes',
    '--protect', 'docs/**', '--scope', 'src/**', '--dep', 'DEP', '--priority', '7', '--timeout', '45',
  ])
  assert.equal(r.code, 0, r.stderr)

  const task = repo.task('My-task_1')
  assert.equal(task.id, 'My-task_1')
  assert.equal(task.title, 'Add the widget')
  assert.equal(task.goal, 'src/widget.txt exists')
  assert.equal(task.kind, 'change')
  assert.equal(task.priority, 7)
  assert.deepEqual(task.acceptance, ['src/widget.txt exists', 'nothing else changes'])
  assert.deepEqual(task.check, { cmd: 'test -f src/widget.txt', timeoutSec: 45 })
  assert.deepEqual(task.protected, ['docs/**'])
  assert.deepEqual(task.scope, ['src/**'])
  assert.deepEqual(task.deps, ['DEP'])
  assert.equal(task.origin, 'human')
  assert.equal(task.status, 'ready', 'an admitted human task is ready at once')
  assert.deepEqual(task.attempts, [])
  assert.deepEqual(task.flags, [])
  assert.equal(task.accepted, null)
  assert.equal(task.lease, null)

  const journal = repo.journal()
  assert.ok(journal.some((e) => e.type === 'task.created' && e.taskId === 'My-task_1' && e.origin === 'human'))
  assert.ok(journal.some((e) => e.type === 'task.contract' && e.taskId === 'My-task_1' && e.result === 'admitted'))

  // Without --id ratchet assigns "T" + 4 digits.
  const auto = repo.run(['task', 'add', '--title', 'Auto id', '--goal', 'src/auto.txt exists', '--check', 'test -f src/auto.txt'])
  assert.equal(auto.code, 0, auto.stderr)
  assert.match(byTitle(repo, 'Auto id').id, /^T\d{4}$/)
})

test('11 task add: a check that already passes stores the task as rejected and exits 4', () => {
  const repo = project({ agents: { w: DO_TASK } })

  const r = repo.run(['task', 'add', '--id', 'NOOP', '--title', 'nothing to do', '--goal', 'src/add.mjs exists', '--check', 'test -f src/add.mjs'])
  assert.equal(r.code, 4)

  const task = repo.task('NOOP')
  assert.equal(task.status, 'rejected')
  assert.equal(task.statusReason, 'check-passes-on-baseline')
  assert.ok(events(repo, 'task.contract').some((e) => e.taskId === 'NOOP' && e.result === 'check-passes-on-baseline'))

  tick(repo)
  assert.equal(counter(repo, 'w'), 0, 'a rejected task is never dispatched')
})

test('11 task add --unprotected: an empty protected set is rejected (check-unprotected) unless the human overrides it, which sets self-graded', () => {
  const repo = project({ config: { project: { protected: [] } } })
  const base = ['--title', 'unguarded', '--goal', 'src/u.txt exists', '--check', 'test -f src/u.txt']

  const refused = repo.run(['task', 'add', '--id', 'U1', ...base])
  assert.equal(refused.code, 4)
  assert.equal(repo.task('U1').status, 'rejected')
  assert.equal(repo.task('U1').statusReason, 'check-unprotected')

  const allowed = repo.run(['task', 'add', '--id', 'U2', ...base, '--unprotected'])
  assert.equal(allowed.code, 0, allowed.stderr)
  assert.equal(repo.task('U2').status, 'ready')
  assert.ok(repo.task('U2').flags.includes('self-graded'))
})

test('11 task import: creates tasks from a JSON array of partial records; a rejected one makes it exit 4', () => {
  const repo = project()
  const good = join(repo.aux, 'import-good.json')
  writeFileSync(good, JSON.stringify([
    { id: 'IMP1', title: 'import one', goal: 'src/IMP1.txt exists', check: { cmd: 'test -f src/IMP1.txt', timeoutSec: 30 }, acceptance: ['src/IMP1.txt exists'], priority: 7, scope: ['src/**'] },
    { title: 'import two', goal: 'src/two.txt exists', check: { cmd: 'test -f src/two.txt', timeoutSec: 30 } },
  ]))

  const r = repo.run(['task', 'import', good])
  assert.equal(r.code, 0, r.stderr)
  const one = repo.task('IMP1')
  assert.equal(one.title, 'import one')
  assert.equal(one.goal, 'src/IMP1.txt exists')
  assert.deepEqual(one.check, { cmd: 'test -f src/IMP1.txt', timeoutSec: 30 })
  assert.deepEqual(one.acceptance, ['src/IMP1.txt exists'])
  assert.equal(one.priority, 7)
  assert.deepEqual(one.scope, ['src/**'])
  assert.equal(one.origin, 'human')
  assert.equal(one.status, 'ready')
  const two = byTitle(repo, 'import two')
  assert.match(two.id, /^T\d{4}$/)
  assert.equal(two.status, 'ready')
  assert.equal(two.check.cmd, 'test -f src/two.txt')

  const mixed = join(repo.aux, 'import-mixed.json')
  writeFileSync(mixed, JSON.stringify([
    { id: 'IMP3', title: 'import three', goal: 'src/IMP3.txt exists', check: { cmd: 'test -f src/IMP3.txt', timeoutSec: 30 } },
    { id: 'IMP4', title: 'import four', goal: 'already true', check: { cmd: 'test -f src/add.mjs', timeoutSec: 30 } },
  ]))
  const r2 = repo.run(['task', 'import', mixed])
  assert.equal(r2.code, 4, 'storing a task as rejected makes the answer "no"')
  assert.equal(repo.task('IMP3').status, 'ready')
  assert.equal(repo.task('IMP4').status, 'rejected')
  assert.equal(repo.task('IMP4').statusReason, 'check-passes-on-baseline')
})

test('11 task list / task show: read the ledger', () => {
  const repo = project()
  addTask(repo, 'LIST-ONE')
  addTask(repo, 'LIST-TWO')
  const ledger = () => JSON.stringify(repo.tasks())
  const before = ledger()

  const list = repo.run(['task', 'list'])
  assert.equal(list.code, 0, list.stderr)
  assert.ok(list.stdout.includes('LIST-ONE') && list.stdout.includes('LIST-TWO'))
  const listed = JSON.stringify(repo.json(['task', 'list']))
  assert.ok(listed.includes('"LIST-ONE"') && listed.includes('"LIST-TWO"'))

  const show = repo.run(['task', 'show', 'LIST-ONE'])
  assert.equal(show.code, 0, show.stderr)
  assert.ok(show.stdout.includes('LIST-ONE'))
  assert.ok(show.stdout.includes('task LIST-ONE'), 'the title is shown')
  assert.ok(show.stdout.includes('ready'), 'the status is shown')
  assert.ok(!show.stdout.includes('LIST-TWO'))
  const shown = findObject(repo.json(['task', 'show', 'LIST-ONE']), (o) => o.id === 'LIST-ONE')
  assert.ok(shown, 'task show --json contains the task record')
  assert.equal(shown.status, 'ready')
  assert.equal(shown.check.cmd, 'test -f src/LIST-ONE.txt')

  assert.equal(ledger(), before, 'reading does not change the ledger')
})

test('11 task approve --all: approves every proposed task and leaves rejected ones alone', () => {
  const repo = planRepo({
    planner: plannerBody({
      files: { ...contractFile('alpha'), ...contractFile('beta'), 'test/noop.check.sh': 'exit 0\n' },
      tasks: [planned('alpha'), planned('beta'), planned('noop')],
    }),
  })
  repo.run(['plan'])
  assert.equal(byTitle(repo, 'add alpha').status, 'proposed')
  assert.equal(byTitle(repo, 'add beta').status, 'proposed')

  const r = repo.run(['task', 'approve', '--all'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(byTitle(repo, 'add alpha').status, 'ready')
  assert.equal(byTitle(repo, 'add beta').status, 'ready')
  assert.equal(byTitle(repo, 'add noop').status, 'rejected')
})

test('11 task reject: sets status superseded with statusReason "human-reject"', () => {
  const repo = project({ agents: { w: DO_TASK } })
  addTask(repo, 'A')

  const r = repo.run(['task', 'reject', 'A'])
  assert.equal(r.code, 0, r.stderr)
  const task = repo.task('A')
  assert.equal(task.status, 'superseded')
  assert.equal(task.statusReason, 'human-reject')
  const change = events(repo, 'task.status').find((e) => e.taskId === 'A' && e.to === 'superseded')
  assert.ok(change, 'the transition is journaled')
  assert.equal(change.from, 'ready')
  assert.ok('reason' in change)

  tick(repo)
  assert.equal(counter(repo, 'w'), 0, 'a superseded task is never dispatched')
  assert.deepEqual(repo.task('A').attempts, [])
})

test('11 task retry: returns a failed task to ready with its counters reset, tier and attempts unchanged', () => {
  const repo = project({
    agents: {
      w: `const call = bump()
if (call >= 3) write('src/A.txt', 'done')`,
    },
    config: { attempts: { perTier: 2 }, tick: { maxAttempts: 4 } },
  })
  addTask(repo, 'A')

  tick(repo)
  let task = repo.task('A')
  assert.equal(task.status, 'failed', 'attempts are exhausted on the only tier')
  assert.deepEqual(task.attempts.map((a) => a.outcome), ['no-change', 'no-change'])
  assert.equal(task.failedInTier, 2)
  assert.equal(openEscalations(repo, 'task-failed').filter((e) => e.taskId === 'A').length, 1)

  const r = repo.run(['task', 'retry', 'A'])
  assert.equal(r.code, 0, r.stderr)
  task = repo.task('A')
  assert.equal(task.status, 'ready')
  assert.equal(task.failedInTier, 0)
  assert.equal(task.verifyRounds, 0)
  assert.equal(task.rebaseRetries, 0)
  assert.equal(task.blockedBumped, false)
  assert.equal(task.tier, 0)
  assert.equal(task.attempts.length, 2)

  tick(repo)
  task = repo.task('A')
  assert.equal(task.status, 'accepted')
  assert.deepEqual(task.attempts.map((a) => a.n), [1, 2, 3])
})

test('11 task retry: returns a blocked task to ready and clears blockedBumped, leaving tier and attempts unchanged', () => {
  const repo = project({
    agents: { w: BLOCKED, w2: BLOCKED },
    config: { roles: { worker: ['w', 'w2'] }, tick: { maxAttempts: 4 } },
  })
  addTask(repo, 'A')

  tick(repo)
  let task = repo.task('A')
  assert.equal(task.status, 'blocked')
  assert.deepEqual(task.attempts.map((a) => a.outcome), ['blocked-report', 'blocked-report'])
  assert.deepEqual(task.attempts.map((a) => a.runner), ['w', 'w2'], 'a blocked report moves the task up one tier first')
  assert.deepEqual(task.attempts.map((a) => a.tier), [0, 1])
  assert.equal(task.tier, 1)
  assert.equal(task.blockedBumped, true)
  assert.equal(task.failedInTier, 0, 'a blocked report is never a failed attempt')
  assert.equal(openEscalations(repo, 'task-blocked').length, 1)
  assert.ok(!prompts(repo, 'w2')[0].prompt.includes('ZZ-BLOCKER'), 'the next worker does not see the report')

  const r = repo.run(['task', 'retry', 'A'])
  assert.equal(r.code, 0, r.stderr)
  task = repo.task('A')
  assert.equal(task.status, 'ready')
  assert.equal(task.blockedBumped, false)
  assert.equal(task.tier, 1)
  assert.equal(task.attempts.length, 2)
  assert.equal(task.failedInTier, 0)
  assert.equal(task.verifyRounds, 0)
  assert.equal(task.rebaseRetries, 0)
})

test('11 status --json: returns exactly the documented keys', () => {
  const repo = project()

  let s = repo.status()
  assert.deepEqual(Object.keys(s).sort(), STATUS_KEYS)
  assert.equal(s.tick, 0)
  assert.equal(s.integration, repo.rev('ratchet/integration'))
  assert.deepEqual(s.holds, [])
  assert.deepEqual(s.escalations, [])
  assert.equal(s.goalMet, null)
  assert.equal(s.canary, null)
  assert.ok(!s.halted)
  assert.ok(!s.paused)
  assert.ok(s.tasks && typeof s.tasks === 'object' && !Array.isArray(s.tasks))
  assert.ok(s.budget && typeof s.budget === 'object')

  tick(repo) // idle, but it took the lock, so it counts
  addTask(repo, 'S1')
  s = repo.status()
  assert.deepEqual(Object.keys(s).sort(), STATUS_KEYS)
  assert.equal(s.tick, 1)
  assert.deepEqual(s.tasks.ready, ['S1'])
  for (const [status, ids] of Object.entries(s.tasks)) {
    assert.ok(TASK_STATUSES.includes(status), `unknown status key "${status}"`)
    assert.ok(Array.isArray(ids), `tasks.${status} is a list of ids`)
  }
})

test('11 status --json / sentinels: paused and halted follow pause, resume, halt and unhalt, and a tick exits 2 meanwhile', () => {
  const repo = project()

  assert.equal(repo.run(['pause']).code, 0)
  assert.ok(repo.status().paused)
  tick(repo, 2)
  assert.ok(events(repo, 'tick.skipped').some((e) => e.reason === 'pause'))

  assert.equal(repo.run(['resume']).code, 0)
  assert.ok(!repo.status().paused)
  tick(repo, 0)

  assert.equal(repo.run(['halt', 'maintenance window']).code, 0)
  assert.ok(repo.status().halted)
  tick(repo, 2)
  assert.ok(events(repo, 'tick.skipped').some((e) => e.reason === 'halt'))

  assert.equal(repo.run(['unhalt']).code, 0)
  assert.ok(!repo.status().halted)
  tick(repo, 0)
  assert.deepEqual(Object.keys(repo.status()).sort(), STATUS_KEYS)
})

test('11 escalations / decide: lists the open escalation, resolves it and appends the ruling to DECISIONS.md', () => {
  const repo = project({ agents: { w: BLOCKED } })
  addTask(repo, 'A', { priority: 1 })
  addTask(repo, 'B', { priority: 2 })
  tick(repo)

  assert.equal(repo.task('A').status, 'blocked')
  assert.equal(repo.task('A').attempts[0].claimedDone, false)
  const open = openEscalations(repo)
  assert.equal(open.length, 2)
  const forA = open.find((e) => e.taskId === 'A')
  const forB = open.find((e) => e.taskId === 'B')
  assert.ok(forA && forB)
  assert.ok(existsSync(repo.state('escalations', `${forA.id}.json`)), 'the record is stored as escalations/<id>.json')
  assert.equal(forA.kind, 'task-blocked')
  assert.equal(forA.status, 'open')
  assert.equal(typeof forA.question, 'string')
  assert.ok(!Number.isNaN(Date.parse(forA.createdAt)))
  const text = JSON.stringify(forA)
  assert.ok(text.includes('ZZ-BLOCKER') && text.includes('ZZ-REQUEST') && text.includes('ZZ-RESUME'), 'the escalation carries blocker, request and resumeCondition')
  assert.ok(events(repo, 'escalation.open').some((e) => e.id === forA.id && e.kind === 'task-blocked' && e.taskId === 'A'))

  const listing = repo.run(['escalations'])
  assert.equal(listing.code, 0, listing.stderr)
  assert.ok(listing.stdout.includes(forA.id) && listing.stdout.includes(forB.id))
  const listed = JSON.stringify(repo.json(['escalations']))
  assert.ok(listed.includes(`"${forA.id}"`) && listed.includes(`"${forB.id}"`))
  assert.deepEqual([...repo.status().escalations].sort(), [forA.id, forB.id].sort())

  const first = repo.run(['decide', forA.id, 'ZZ-RULING-ONE use the staging credentials'])
  assert.equal(first.code, 0, first.stderr)
  const resolved = repo.readState('escalations', `${forA.id}.json`)
  assert.equal(resolved.status, 'resolved')
  assert.equal(resolved.answer, 'ZZ-RULING-ONE use the staging credentials')
  assert.ok(!Number.isNaN(Date.parse(resolved.resolvedAt)))
  assert.ok(events(repo, 'escalation.resolved').some((e) => e.id === forA.id && e.kind === 'task-blocked' && e.taskId === 'A'))
  assert.deepEqual(repo.status().escalations, [forB.id], 'status lists only open escalations')

  const second = repo.run(['decide', forB.id, 'ZZ-RULING-TWO this one stays blocked'])
  assert.equal(second.code, 0, second.stderr)
  const decisions = readFileSync(repo.state('DECISIONS.md'), 'utf8')
  const at1 = decisions.indexOf('ZZ-RULING-ONE use the staging credentials')
  const at2 = decisions.indexOf('ZZ-RULING-TWO this one stays blocked')
  assert.ok(at1 >= 0 && at2 > at1, 'DECISIONS.md is append-only: both rulings, in order')
  assert.match(decisions, /\d{4}-\d{2}-\d{2}/, 'entries are dated')
  assert.deepEqual(repo.status().escalations, [])
})

test('11 decide --retry: the task returns to ready with counters reset and the next brief carries the decision', () => {
  const repo = project({
    agents: {
      w: `const call = bump()
if (call === 1) report({ status: 'blocked', blocker: 'ZZ-BLOCKER which file name?' })
else write('src/A.txt', 'done')`,
    },
  })
  addTask(repo, 'A')
  tick(repo)
  assert.equal(repo.task('A').status, 'blocked')
  const [escalation] = openEscalations(repo, 'task-blocked')

  const r = repo.run(['decide', escalation.id, 'ZZ-RULING name the file src/A.txt', '--retry'])
  assert.equal(r.code, 0, r.stderr)
  let task = repo.task('A')
  assert.equal(task.status, 'ready')
  assert.equal(task.failedInTier, 0)
  assert.equal(task.verifyRounds, 0)
  assert.equal(task.rebaseRetries, 0)
  assert.equal(task.blockedBumped, false)
  assert.equal(task.attempts.length, 1)
  assert.equal(repo.readState('escalations', `${escalation.id}.json`).status, 'resolved')

  tick(repo)
  task = repo.task('A')
  assert.equal(task.status, 'accepted')
  const given = prompts(repo, 'w')
  assert.equal(given.length, 2)
  assert.ok(given[1].prompt.includes('ZZ-RULING name the file src/A.txt'), 'the brief contains DECISIONS.md, whole')
})

test('11 decide --supersede: the task is withdrawn', () => {
  const repo = project({ agents: { w: BLOCKED } })
  addTask(repo, 'A')
  tick(repo)
  const [escalation] = openEscalations(repo, 'task-blocked')

  const r = repo.run(['decide', escalation.id, 'Not worth doing', '--supersede'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(repo.task('A').status, 'superseded')
  assert.equal(repo.readState('escalations', `${escalation.id}.json`).status, 'resolved')

  tick(repo)
  assert.equal(counter(repo, 'w'), 1, 'a superseded task is not attempted again')
})

test('11 exit codes: bad arguments, unknown ids and illegal transitions exit 3 and change nothing', () => {
  const repo = project()
  addTask(repo, 'A')
  const snapshot = () => ({
    tasks: JSON.stringify(repo.tasks()),
    escalations: JSON.stringify(repo.escalations()),
    state: readOrNull(repo.state('state.json')),
    config: readOrNull(repo.state('config.json')),
    decisions: readOrNull(repo.state('DECISIONS.md')),
  })
  const before = snapshot()

  const refused = [
    ['frobnicate'],
    ['task', 'show', 'NOPE'],
    ['task', 'approve', 'NOPE'],
    ['task', 'reject', 'NOPE'],
    ['task', 'retry', 'NOPE'],
    ['decide', 'E9999', 'no such escalation'],
    ['task', 'retry', 'A'], // A is ready: retry applies only to failed or blocked tasks
  ]
  for (const args of refused) {
    const r = repo.run(args)
    assert.equal(r.code, 3, `ratchet ${args.join(' ')} exited ${r.code}`)
    assert.deepEqual(snapshot(), before, `ratchet ${args.join(' ')} must not change any file`)
  }
})

/** A project that should pass every doctor check: protected paths, a passing regression command. */
function doctorRepo(config = {}) {
  return project({
    config: deep({ project: { protected: ['test/**'], regression: { cmd: 'sh test/add.check.sh', timeoutSec: 60 } } }, config),
  })
}

test('11 doctor: passes when the project is configured', () => {
  const repo = doctorRepo()

  const r = repo.run(['doctor'])
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`)
})

test('11 doctor: exits 4 when project.protected is empty', () => {
  const repo = doctorRepo({ project: { protected: [] } })

  const r = repo.run(['doctor'])
  assert.equal(r.code, 4, `${r.stdout}\n${r.stderr}`)
  assert.match(`${r.stdout}\n${r.stderr}`, /protected/i, 'the failed check names the protected set')
})

test('11 doctor: exits 4 when project.regression.cmd is empty', () => {
  const repo = doctorRepo({ project: { regression: { cmd: '' } } })

  const r = repo.run(['doctor'])
  assert.equal(r.code, 4, `${r.stdout}\n${r.stderr}`)
  assert.match(`${r.stdout}\n${r.stderr}`, /regression/i, 'the failed check names the regression command')
})

test('11 doctor: exits 4 when the regression command does not pass on mainBranch', () => {
  const repo = doctorRepo({ project: { regression: { cmd: 'exit 1' } } })

  const r = repo.run(['doctor'])
  assert.equal(r.code, 4, `${r.stdout}\n${r.stderr}`)
})

test('11 timer print: outputs a unit containing the node path and PATH without installing anything', () => {
  const repo = project()
  const home = tmp('ratchet-home-')
  const shims = tmp('ratchet-shims-')
  const shimLog = join(tmp('ratchet-shimlog-'), 'calls.log')
  for (const name of ['launchctl', 'systemctl']) {
    const file = join(shims, name)
    writeFileSync(file, `#!/bin/sh\necho "${name} $*" >> '${shimLog}'\nexit 0\n`)
    chmodSync(file, 0o755)
  }

  const r = repo.run(['timer', 'print'], {
    env: { HOME: home, XDG_CONFIG_HOME: join(home, '.config'), PATH: `${shims}:${process.env.PATH}` },
  })
  assert.equal(r.code, 0, r.stderr)
  assert.ok(r.stdout.includes(process.execPath), 'the unit names the absolute path of the running node binary')
  assert.ok(r.stdout.includes(shims), "the unit carries the caller's PATH")
  assert.ok(r.stdout.includes('tick'), 'the unit runs `tick`')

  assert.deepEqual(readdirSync(home, { recursive: true }), [], 'print writes no unit file')
  assert.equal(existsSync(shimLog), false, 'print does not call launchctl or systemctl')
})

test('11 gc: never deletes a receipt named by an accepted.receipt, nor evidence of an accepted task', () => {
  const repo = project({
    agents: {
      w: `bump()
if (TASK_ID !== 'X') write('src/' + TASK_ID + '.txt', 'done')`,
    },
    config: { tick: { maxAttempts: 3 }, retention: { evidenceDays: 30 } },
  })
  addTask(repo, 'A', { priority: 1 })
  addTask(repo, 'B', { priority: 2 })
  addTask(repo, 'X', { priority: 3 })
  tick(repo)

  assert.equal(repo.task('A').status, 'accepted')
  assert.equal(repo.task('B').status, 'accepted')
  assert.equal(repo.task('X').attempts.length, 1)
  assert.equal(repo.run(['review', 'ack', 'A']).code, 0)
  assert.equal(repo.task('A').status, 'merged')
  assert.equal(repo.run(['task', 'reject', 'X']).code, 0)
  assert.equal(repo.task('X').status, 'superseded')

  const receiptA = repo.state(repo.task('A').accepted.receipt)
  const receiptB = repo.state(repo.task('B').accepted.receipt)
  const briefB = repo.state(repo.task('B').attempts[0].evidence, 'brief.md')
  const briefX = repo.state(repo.task('X').attempts[0].evidence, 'brief.md')
  for (const file of [receiptA, receiptB, briefB, briefX]) assert.ok(existsSync(file), `${file} exists before gc`)
  const receiptABytes = readFileSync(receiptA, 'utf8')

  // Ninety days later every piece of evidence is older than retention.evidenceDays.
  const later = new Date(Date.now() + 90 * 24 * 3600 * 1000).toISOString()
  const r = repo.run(['gc'], { env: { RATCHET_FAKE_NOW: later, RATCHET_TEST: '1' } })
  assert.equal(r.code, 0, r.stderr)

  assert.ok(existsSync(receiptA), 'the receipt named by a merged task is kept')
  assert.equal(readFileSync(receiptA, 'utf8'), receiptABytes)
  assert.ok(existsSync(receiptB), 'the receipt named by an accepted task is kept')
  assert.ok(existsSync(briefB), 'no evidence of an accepted task is deleted')
  assert.equal(existsSync(briefX), false, 'expired evidence of a superseded task is removed by the sweep')

  // Section 7.5 invariant: the kept receipt still vouches for the accepted commit.
  const a = repo.task('A')
  const receipt = JSON.parse(readFileSync(receiptA, 'utf8'))
  assert.equal(receipt.result, 'pass')
  assert.equal(receipt.tree, repo.git('rev-parse', `${a.accepted.commit}^{tree}`))

  tick(repo)
  assert.equal(existsSync(repo.state('HALT')), false, 'the integrity manifest still verifies after gc')
})

test('11 exit codes: an invalid config.json makes commands exit 3', () => {
  const repo = project()
  const file = repo.state('config.json')
  const good = readFileSync(file, 'utf8')
  const base = JSON.parse(good)
  assert.equal(repo.run(['status']).code, 0)

  const invalid = [
    ['not JSON', '{ "version": 1,'],
    ['unknown top-level key', { ...base, bogusKey: true }],
    ['unknown nested key', deep(base, { limits: { bogusLimit: 1 } })],
    ['missing version', Object.fromEntries(Object.entries(base).filter(([key]) => key !== 'version'))],
    ['claude runner with an empty model', deep(base, { runners: { c: { preset: 'claude', model: '' } } })],
    ['dsh runner with an empty profile', deep(base, { runners: { d: { preset: 'dsh', profile: '' } } })],
    ['command runner without a format', deep(base, { runners: { x: { preset: 'command', argv: ['true'] } } })],
    ['timeoutSec of 0', deep(base, { project: { setup: { cmd: 'true', timeoutSec: 0 } } })],
    ['limits.attemptSeconds of 0', deep(base, { limits: { attemptSeconds: 0 } })],
  ]
  for (const [label, content] of invalid) {
    writeFileSync(file, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`)
    const r = repo.run(['status'])
    assert.equal(r.code, 3, `${label}: status exited ${r.code}`)
  }

  // With an unknown key in place, state-changing commands are refused before doing anything.
  writeFileSync(file, `${JSON.stringify({ ...base, bogusKey: true }, null, 2)}\n`)
  const stateBefore = readOrNull(repo.state('state.json'))
  const commands = [
    ['tick'],
    ['task', 'list'],
    ['metrics'],
    ['task', 'add', '--id', 'NEVER', '--title', 't', '--goal', 'g', '--check', 'test -f src/never.txt'],
  ]
  for (const args of commands) {
    const r = repo.run(args)
    assert.equal(r.code, 3, `ratchet ${args.join(' ')} exited ${r.code} with an invalid config.json`)
  }
  assert.deepEqual(repo.tasks(), [], 'no task was created')
  assert.equal(readOrNull(repo.state('state.json')), stateBefore, 'state.json is unchanged')
  assert.equal(existsSync(repo.state('HALT')), false)

  writeFileSync(file, good)
  assert.equal(repo.run(['status']).code, 0, 'the original config is valid again')
})

test('11 / 4 config: a null verifier with verification.mode other than "off" is a validation error naming both keys', () => {
  const repo = project()
  const file = repo.state('config.json')
  const base = JSON.parse(readFileSync(file, 'utf8'))

  writeFileSync(file, `${JSON.stringify(deep(base, { roles: { verifier: null }, verification: { mode: 'required' } }), null, 2)}\n`)
  const r = repo.run(['status'])
  assert.equal(r.code, 3)
  const output = `${r.stdout}\n${r.stderr}`
  assert.ok(output.includes('roles.verifier'), 'the error names roles.verifier')
  assert.ok(output.includes('verification.mode'), 'the error names verification.mode')
})

// ---------------------------------------------------------------------------------------------
// 12.2 `ratchet dsh setup`
// ---------------------------------------------------------------------------------------------

test('12.2 dsh setup: writes the worker overlay with the copied rows, credentials, the plugin insert and the headless-runner override, and adds runner "local"', () => {
  const repo = dshRepo()
  const desktop = profilePatch('ratchet-test-route', 'ratchet-test-model')
  const home = fakeDshHome({ desktop: desktop.text })

  const r = repo.run(['dsh', 'setup'], { env: { DSH_HOME: home } })
  assert.equal(r.code, 0, r.stderr)

  assert.ok(existsSync(overlayPath(repo)), '.ratchet/dsh/worker.patch.yml is written')
  const overlay = readFileSync(overlayPath(repo), 'utf8')
  const rows = overlayRows(overlay)

  // 1. the llm-pi-ai row, copied verbatim from the desktop profile
  assert.ok(overlay.includes(desktop.llmRow), 'the llm-pi-ai row is copied verbatim')
  const llm = findRow(rows, 'llm-pi-ai')
  // 2. an agent-default-model row, copied from the same profile when no --provider/--model is given
  const model = findRow(rows, 'agent-default-model')
  // 3. credentials enabled
  const credentials = findRow(rows, 'credentials')
  // 4. the ratchet-gate plugin inserted by absolute path
  const plugin = rows.findIndex((row) => /\binsert:/.test(row) && /ratchet-gate/.test(row))
  // 5. the headless-runner override
  const runner = findRow(rows, 'headless-runner')

  assert.ok(llm >= 0, 'overlay has the llm-pi-ai row')
  assert.ok(model >= 0, 'overlay has an agent-default-model row')
  assert.ok(credentials >= 0, 'overlay has a credentials row')
  assert.ok(plugin >= 0, 'overlay inserts the ratchet-gate plugin')
  assert.ok(runner >= 0, 'overlay overrides headless-runner')
  assert.ok(llm < model && model < credentials && credentials < plugin && plugin < runner, 'the rows are in the documented order')

  assert.ok(rows[model].includes('ratchet-test-route') && rows[model].includes('ratchet-test-model'), 'the default model is copied from the profile')
  assert.match(rows[credentials], /\bdisabled:\s*false\b/, 'credentials has disabled: false')
  const pluginPath = rows[plugin].match(/(\/[^\s'"]*ratchet-gate\/index\.js)/)
  assert.ok(pluginPath && isAbsolute(pluginPath[1]), 'the plugin is inserted by absolute path to its index.js')
  assert.match(rows[plugin], /\bconfig:/, 'the plugin row carries its config')
  assert.match(rows[runner], /\binject:/, 'the headless-runner override sets inject')

  assert.ok(!overlay.includes('theme-settings') && !overlay.includes('session-title'), 'unrelated profile rows are not copied')

  const config = repo.readState('config.json')
  assert.ok(config.runners.local, 'a runner named local is added')
  assert.equal(config.runners.local.preset, 'dsh')
  assert.ok(
    (config.runners.local.patches ?? []).some((p) => isAbsolute(p) && p.endsWith(join('.ratchet', 'dsh', 'worker.patch.yml'))),
    'runner local uses the generated overlay',
  )
  assert.ok(config.runners.w, 'existing runners are kept')
  assert.equal(repo.run(['status']).code, 0, 'the configuration is still valid')
})

test('12.2 dsh setup --provider/--model: the agent-default-model row comes from the flags', () => {
  const repo = dshRepo()
  const desktop = profilePatch('ratchet-test-route', 'ratchet-test-model')
  const home = fakeDshHome({ desktop: desktop.text })

  const r = repo.run(['dsh', 'setup', '--provider', 'flag-route', '--model', 'flag-model'], { env: { DSH_HOME: home } })
  assert.equal(r.code, 0, r.stderr)

  const overlay = readFileSync(overlayPath(repo), 'utf8')
  const rows = overlayRows(overlay)
  assert.ok(overlay.includes(desktop.llmRow), 'the llm-pi-ai row is still copied from the profile')
  const model = findRow(rows, 'agent-default-model')
  assert.ok(model >= 0)
  assert.ok(rows[model].includes('flag-route') && rows[model].includes('flag-model'))
  assert.ok(!rows[model].includes('ratchet-test-model'), "the profile's default model is not used")
})

test('12.2 dsh setup --from-profile: provider rows are copied from the named profile', () => {
  const repo = dshRepo()
  const desktop = profilePatch('desktop-route', 'desktop-model')
  const work = profilePatch('work-route', 'work-model')
  const home = fakeDshHome({ desktop: desktop.text, work: work.text })

  const r = repo.run(['dsh', 'setup', '--from-profile', 'work'], { env: { DSH_HOME: home } })
  assert.equal(r.code, 0, r.stderr)

  const overlay = readFileSync(overlayPath(repo), 'utf8')
  assert.ok(overlay.includes(work.llmRow), "the named profile's llm-pi-ai row is copied verbatim")
  assert.ok(!overlay.includes('desktop-route'), 'nothing is taken from the default profile')
  const rows = overlayRows(overlay)
  const model = findRow(rows, 'agent-default-model')
  assert.ok(model >= 0 && rows[model].includes('work-route') && rows[model].includes('work-model'))
})

test('12.2 dsh setup --with-plugin: adds an insert row for each path, after the headless-runner override', () => {
  const repo = dshRepo()
  const home = fakeDshHome({ desktop: profilePatch('ratchet-test-route', 'ratchet-test-model').text })
  const pluginDir = tmp('ratchet-plugins-')
  const extras = ['extra-one', 'extra-two'].map((name) => {
    mkdirSync(join(pluginDir, name), { recursive: true })
    writeFileSync(join(pluginDir, name, 'package.json'), '{ "type": "module" }\n')
    writeFileSync(join(pluginDir, name, 'index.js'), `export const name = '${name}'\nexport function apply() {}\n`)
    return join(pluginDir, name, 'index.js')
  })

  const r = repo.run(['dsh', 'setup', '--with-plugin', extras[0], '--with-plugin', extras[1]], { env: { DSH_HOME: home } })
  assert.equal(r.code, 0, r.stderr)

  const rows = overlayRows(readFileSync(overlayPath(repo), 'utf8'))
  const runner = findRow(rows, 'headless-runner')
  assert.ok(runner >= 0)
  for (const extra of extras) {
    const at = rows.findIndex((row) => /\binsert:/.test(row) && row.includes(extra))
    assert.ok(at >= 0, `an insert row names ${extra}`)
    assert.ok(at > runner, 'the --with-plugin rows come after the headless-runner override')
  }
})

test('12.2 / 9.6 dsh setup: the overlay is covered by the integrity manifest', () => {
  const repo = dshRepo()
  const home = fakeDshHome({ desktop: profilePatch('ratchet-test-route', 'ratchet-test-model').text })
  assert.equal(repo.run(['dsh', 'setup'], { env: { DSH_HOME: home } }).code, 0)

  tick(repo, 0) // the manifest verifies right after setup
  assert.equal(existsSync(repo.state('HALT')), false)

  appendFileSync(overlayPath(repo), '\n- id: sandbox-policy\n  disabled: true\n')

  tick(repo, 2)
  assert.ok(existsSync(repo.state('HALT')), 'an edited overlay halts the supervisor')
  const violations = events(repo, 'integrity.violation')
  assert.ok(violations.length >= 1)
  assert.ok(violations.some((e) => Array.isArray(e.paths) && e.paths.some((p) => p.endsWith('worker.patch.yml'))), 'the violation names the overlay')
  assert.equal(openEscalations(repo, 'integrity').length, 1)
})

// --- Principle 10: nothing waits for the human (sections 6.1 step 3, 7.6, 9.3, 9.6) -------------------

test('9.3 notice escalations (default humanQueue.onFull "notice"): more open escalations than the limit stops nothing', () => {
  const repo = project({
    agents: {
      w: `bump()
if (TASK_ID === 'C') write('src/C.txt', 'done')
else report({ status: 'blocked', blocker: 'no access for ' + TASK_ID })`,
    },
    config: { humanQueue: { maxOpenEscalations: 1 }, tick: { maxAttempts: 4 } },
  })
  addTask(repo, 'A', { priority: 1 })
  addTask(repo, 'B', { priority: 2 })
  addTask(repo, 'C', { priority: 3 })
  tick(repo)
  assert.equal(openEscalations(repo, 'task-blocked').length, 2)
  assert.equal(repo.task('C').status, 'accepted', 'two open questions do not stop C')
  assert.ok(!holdKinds(repo).includes('escalations'))
  assert.ok(state(repo).notices.some((n) => n.kind === 'escalations'), 'the notice is recorded')
  assert.ok(events(repo, 'notice').some((e) => e.kind === 'escalations'))
  assert.ok(repo.status().notices.some((n) => n.kind === 'escalations'), 'status reports the notice')
})

test('9.3 notice no-progress (default progress.onNoProgress "notice"): failed attempts do not stop dispatch, and a no-progress question is opened', () => {
  const repo = project({
    agents: { w: `const call = bump()
if (call >= 4) write('src/A.txt', 'done')` },
    config: { progress: { noProgressFailedAttempts: 2 }, attempts: { perTier: 10 }, tick: { maxAttempts: 4 } },
  })
  addTask(repo, 'A')
  tick(repo)
  const task = repo.task('A')
  assert.deepEqual(task.attempts.map((a) => a.outcome), ['no-change', 'no-change', 'no-change', 'accepted'], 'the failures did not stop the tick')
  assert.ok(!events(repo, 'hold').some((e) => e.kind === 'no-progress'))
  assert.ok(events(repo, 'notice').some((e) => e.kind === 'no-progress'))
  assert.ok(events(repo, 'escalation.open').some((e) => e.kind === 'no-progress'))
  assert.equal(openEscalations(repo, 'no-progress').length, 0, 'the question closed when the task got through')
})

test('7.6 audit (default audit.onCritical "replan"): a supported critical finding opens a question that stops nothing and makes a plan due with the finding', () => {
  const critical = {
    verdict: 'continue',
    findings: [{ severity: 'critical', claim: 'ZZ-CLAIM add returns the wrong sum', evidence: [{ type: 'cmd', cmd: CMD_VIOLATION, expect: 'fail' }] }],
    questions: [],
  }
  const repo = auditRepo(`const call = bump()
out('audit', call === 1 ? ${JSON.stringify(critical)} : ${JSON.stringify(CONTINUE)})`, {
    agents: { p: `bump()\nnote('plan', prompt.includes('ZZ-CLAIM') ? 'with-finding' : 'without-finding')\nout('plan', { tasks: [] })` },
    config: { roles: { planner: 'p' } },
  })
  addTask(repo, 'B', { priority: 2 })
  runAudit(repo, 'A')

  assert.ok(!holdKinds(repo).includes('audit'), 'no hold')
  const escalations = openEscalations(repo, 'audit')
  assert.equal(escalations.length, 1)
  assert.ok(JSON.stringify(escalations[0]).includes('ZZ-CLAIM'))
  assert.deepEqual(notes(repo, 'p', 'plan'), ['with-finding'], 'the planner was given the finding on the same tick')
  tickUntil(repo, () => repo.task('B').status === 'accepted')
})

test('9.6 operator files (default limits.onOperatorEdit "restore"): a hand edit of LESSONS.md is set aside and the sealed text put back; nothing halts', () => {
  const repo = project({ agents: { w: DO_TASK } })
  assert.equal(repo.run(['lessons', 'add', 'ZZ-SEALED keep changes small']).code, 0)
  const file = repo.state('LESSONS.md')
  const sealed = readFileSync(file, 'utf8')
  appendFileSync(file, '- ZZ-HAND edited outside ratchet\n')
  addTask(repo, 'A')
  tick(repo)
  assert.ok(!repo.exists('.ratchet/HALT'), 'not halted')
  assert.equal(repo.task('A').status, 'accepted')
  assert.equal(readFileSync(file, 'utf8'), sealed, 'the sealed text is back')
  const restored = events(repo, 'operator.restored')
  assert.equal(restored.length, 1)
  assert.equal(restored[0].path, 'LESSONS.md')
  assert.ok(readFileSync(repo.state(restored[0].setAside), 'utf8').includes('ZZ-HAND'), 'the edit is kept aside')
  const brief = prompts(repo, 'w').at(-1).prompt
  assert.ok(brief.includes('ZZ-SEALED') && !brief.includes('ZZ-HAND'), 'the worker got the sealed lessons only')
  const notesOut = repo.run(['notes'])
  assert.ok(notesOut.stdout.includes('lessons set --file'), 'the operator is told how to apply the edit')
})

test('6.1 step 3 (default goal.onEdit "keep-approved"): an edited GOAL.md does not halt; work goes on under the approved goal until goal approve', () => {
  const repo = project({ agents: { w: DO_TASK } })
  writeFileSync(repo.state('GOAL.md'), '# Goal\n\nZZ-EDITED a new goal nobody approved yet\n')
  addTask(repo, 'A')
  tick(repo)
  assert.ok(!repo.exists('.ratchet/HALT'))
  assert.equal(repo.task('A').status, 'accepted')
  assert.ok(!prompts(repo, 'w').at(-1).prompt.includes('ZZ-EDITED'), 'the brief has the approved goal')
  assert.ok(repo.status().notices.some((n) => n.kind === 'goal-edited'))

  assert.equal(repo.run(['goal', 'approve']).code, 0)
  addTask(repo, 'B')
  tick(repo)
  assert.ok(!repo.status().notices.some((n) => n.kind === 'goal-edited'), 'approval clears the notice')
  assert.ok(prompts(repo, 'w').at(-1).prompt.includes('ZZ-EDITED'), 'the approved new goal reaches the next brief')
})

test('11.4 task priority, edit and hold: the next tick runs the reordered task with the edited text and leaves the held task out without a question', () => {
  const repo = project({ agents: { w: DO_TASK }, config: { tick: { maxAttempts: 1 } } })
  addTask(repo, 'FIRST', { priority: 10 })
  addTask(repo, 'SECOND', { priority: 20 })
  addTask(repo, 'HELD', { priority: 1 })
  assert.equal(repo.run(['task', 'priority', 'SECOND', '5']).code, 0)
  assert.equal(repo.run(['task', 'edit', 'SECOND', '--goal', 'ZZ-EDITED goal of SECOND']).code, 0)
  assert.equal(repo.run(['task', 'hold', 'HELD', 'not this week']).code, 0)
  assert.equal(repo.run(['task', 'edit', 'HELD', '--check', 'true']).code, 3, 'the check cannot be edited')

  tick(repo)
  assert.deepEqual(events(repo, 'attempt.start').map((e) => e.taskId), ['SECOND'])
  assert.ok(prompts(repo, 'w').at(-1).prompt.includes('ZZ-EDITED goal of SECOND'), 'the brief has the edited goal')
  assert.deepEqual([repo.task('HELD').status, repo.task('HELD').statusReason], ['blocked', 'human-hold'])
  assert.deepEqual(openEscalations(repo).filter((e) => e.taskId === 'HELD'), [], 'a held task asks no question')

  assert.equal(repo.run(['task', 'retry', 'HELD']).code, 0)
  tick(repo)
  assert.deepEqual(events(repo, 'attempt.start').map((e) => e.taskId), ['SECOND', 'HELD'])
  assert.deepEqual(events(repo, 'task.edited').map((e) => [e.taskId, e.fields]), [['SECOND', ['priority']], ['SECOND', ['goal']]])
})

test('11.5 task tell: guidance waits in the task record, reaches the next brief of that task only, and is marked briefed', () => {
  const repo = project({ agents: { w: DO_TASK }, config: { tick: { maxAttempts: 2 } } })
  addTask(repo, 'TOLD', { priority: 1 })
  addTask(repo, 'OTHER', { priority: 2 })
  const told = repo.run(['task', 'tell', 'TOLD', 'ZZ-TOLD prefer the existing helper', '--by', 'ui:owner', '--json'])
  assert.equal(told.code, 0, told.stderr)
  assert.deepEqual(JSON.parse(told.stdout), { taskId: 'TOLD', guidanceId: 'G1', live: false, state: 'pending' })
  assert.equal(repo.run(['task', 'tell', 'TOLD', `see ${repo.state()}`]).code, 3, 'a text naming the state directory is refused')
  tick(repo)
  const briefs = prompts(repo, 'w')
  assert.ok(briefs.find((p) => p.task === 'TOLD').prompt.includes('ZZ-TOLD prefer the existing helper'))
  assert.ok(!briefs.find((p) => p.task === 'OTHER').prompt.includes('ZZ-TOLD'))
  assert.deepEqual(repo.task('TOLD').guidance.map((e) => [e.id, e.state, e.attempt]), [['G1', 'briefed', 1]])
  assert.deepEqual(events(repo, 'guidance.briefed').map((e) => [e.taskId, e.attempt, e.guidanceIds]), [['TOLD', 1, ['G1']]])
  assert.equal(events(repo, 'task.told')[0].by, 'ui:owner')
})
