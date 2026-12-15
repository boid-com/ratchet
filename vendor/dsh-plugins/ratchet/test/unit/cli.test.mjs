/**
 * The command line, end to end: through the kit (the real `bin/ratchet.mjs` in a child process) for the
 * main flow, and through `main()` in this process, which is the same code without the cost of starting
 * node, for every command and every refusal.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { defaultWaitSeconds, GOAL_TEMPLATE, GOAL_TEMPLATE_MARKER, USAGE, isGoalTemplate, main, parseArgs, statusDocument } from '../../src/cli.mjs'
import { openProject } from '../../src/context.mjs'
import { EXIT_IN_HANDS } from '../../src/requests.mjs'
import { openEscalation } from '../../src/escalations.mjs'
import { createTask, updateTask } from '../../src/ledger.mjs'
import { acquireLock } from '../../src/lock.mjs'
import { loadState, updateState } from '../../src/state.mjs'
import { DEFAULT_GOAL, FAST, agent, counter, makeRepo, personEnv, prompts, ratchetAsync, tmp, waitFor } from '../helpers/kit.mjs'
// Imported for its effect too: sealed writes made in this process skip the flush to the drive.
import { cleanup } from '../helpers/unit-tick.mjs'
import { versionSnapshot } from '../helpers/version-snapshot.mjs'

after(() => cleanup())

// The suites are independent (every test builds its own repository), so they run side by side; see the
// end of the file. Each command run in this process registers signal handlers while it runs.
process.setMaxListeners(64)
const suites = []
const suite = (name, body) => suites.push([name, body])

const FILES = {
  'src/add.mjs': 'export const add = (a, b) => a + b\n',
  'test/add.check.sh': 'grep -q "a + b" src/add.mjs\n',
}
const TASK_STATUSES = ['proposed', 'rejected', 'ready', 'running', 'gated', 'accepted', 'merged', 'blocked', 'failed', 'satisfied', 'superseded']
// 'notes' added with section 9.8 (notes for the operator).
// 'lock' added with section 11.2 (who holds the supervisor lock).
// FLOW.md F5.2 added `assurance` to the documented keys (DESIGN.md section 11).
const STATUS_KEYS = ['assurance', 'attention', 'budget', 'canary', 'escalations', 'goalMet', 'halted', 'holds', 'integration', 'lock', 'notes', 'notices', 'paused', 'stoppedForHuman', 'tasks', 'tick']

/** Worker that makes the check `test -f src/<id>.txt` pass. */
const DO_TASK = "bump()\nwrite('src/' + TASK_ID + '.txt', 'done')"
/** Worker that files a valid blocked report. */
const BLOCKED = "bump()\nreport({ status: 'blocked', blocker: 'ZZ-BLOCKER no access', request: 'ZZ-REQUEST grant it', resumeCondition: 'when granted' })"
/** Worker that changes nothing. */
const IDLE = 'bump()'

/** The environment a command gets here: a person's (`personEnv`), without git and ratchet variables. */
const ENV = (() => {
  const env = personEnv()
  for (const name of Object.keys(env)) {
    if (name.startsWith('GIT_') || name.startsWith('RATCHET_')) delete env[name]
  }
  return env
})()

function merge(base, extra) {
  if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) return extra
  const out = base !== null && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {}
  for (const [key, value] of Object.entries(extra)) out[key] = merge(out[key], value)
  return out
}

/** Run the CLI in this process against a kit repository. */
async function cli(repo, args, { env = {}, cwd = repo.dir, where = ['--repo', repo.dir] } = {}) {
  let stdout = ''
  let stderr = ''
  const code = await main([...args, ...where], {
    env: { ...ENV, ...env },
    cwd,
    stdout: { write: (text) => { stdout += text } },
    stderr: { write: (text) => { stderr += text } },
  })
  return { code, stdout, stderr }
}

/** Run with --json and parse the one document on stdout. */
async function json(repo, args, options) {
  const r = await cli(repo, [...args, '--json'], options)
  let value
  try {
    value = JSON.parse(r.stdout)
  } catch {
    assert.fail(`ratchet ${args.join(' ')} --json exited ${r.code} without one JSON document on stdout:\n${r.stdout}\n${r.stderr}`)
  }
  return { ...r, value }
}

function expectCode(result, code, what = '') {
  assert.equal(result.code, code, `${what} exited ${result.code}, expected ${code}\n${result.stdout}\n${result.stderr}`)
  return result
}

/** Deep-merge into config.json by hand and re-seal, as a human does. */
async function configure(repo, partial) {
  const file = repo.state('config.json')
  writeFileSync(file, `${JSON.stringify(merge(JSON.parse(readFileSync(file, 'utf8')), partial), null, 2)}\n`)
  expectCode(await cli(repo, ['trust']), 0, 'trust')
}

/** An initialised project with an approved goal, `test/**` protected and one runner per agent body. */
async function setup({ files = FILES, agents = { w: DO_TASK }, config = {}, goal = DEFAULT_GOAL } = {}) {
  const repo = makeRepo({ files })
  const runners = {}
  for (const [name, body] of Object.entries(agents)) runners[name] = agent(repo, name, body)
  expectCode(await cli(repo, ['init', '--main', repo.main]), 0, 'init')
  writeFileSync(repo.state('GOAL.md'), goal)
  expectCode(await cli(repo, ['goal', 'approve']), 0, 'goal approve')
  const others = ['planner', 'verifier', 'auditor'].map((role) => config.roles?.[role]).filter(Boolean)
  const base = { worktreeRoot: repo.work, project: { protected: ['test/**'] }, roles: { worker: Object.keys(runners).filter((name) => !others.includes(name)) }, runners }
  await configure(repo, merge(merge(FAST, base), config))
  return repo
}

const addTask = async (repo, id, extra = []) => {
  expectCode(await cli(repo, ['task', 'add', '--id', id, '--title', `task ${id}`, '--goal', `make the check of ${id} pass`, '--check', `test -f src/${id}.txt`, ...extra]), 0, `task add ${id}`)
  return repo.task(id)
}

const context = (repo) => openProject({ repo: repo.dir, env: ENV, log: () => {} })
const events = (repo, type) => repo.journal().filter((event) => event.type === type)
const actions = (repo) => events(repo, 'human.action').map((event) => event.action)
const openEscalations = (repo, kind) => repo.escalations().filter((entry) => entry.status === 'open' && (kind === undefined || entry.kind === kind))

/** SHA-256 of every file in the state directory, by relative path. */
function snapshot(repo) {
  const out = {}
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const name = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(join(dir, entry.name), name)
      else if (entry.isFile()) out[name] = createHash('sha256').update(readFileSync(join(dir, entry.name))).digest('hex')
    }
  }
  if (existsSync(repo.state())) walk(repo.state(), '')
  return out
}

/** Assert that a command is refused with exit 3 and leaves every file of the state directory as it was. */
async function refused(repo, args, options) {
  const before = snapshot(repo)
  const r = await cli(repo, args, options)
  assert.equal(r.code, 3, `ratchet ${args.join(' ')} exited ${r.code}, expected 3\n${r.stdout}\n${r.stderr}`)
  assert.match(r.stderr, /^ratchet: /, 'the refusal is explained on stderr')
  assert.deepEqual(snapshot(repo), before, `ratchet ${args.join(' ')} must not change any file`)
  return r
}

// ---------------------------------------------------------------------------------------------
// Through the kit: the real entry point in a child process
// ---------------------------------------------------------------------------------------------

suite('cli through the kit (bin/ratchet.mjs in a child process)', () => {
  test('init, goal approve, task add (admitted and rejected), tick with a fake worker, status --json, review, pause and halt, exit codes', async () => {
    const repo = makeRepo({ files: FILES })
    const head = repo.rev('HEAD')
    /** The kit's child process, awaited, so the other suites keep running meanwhile. */
    const run = (args, options) => ratchetAsync(repo, args, options).done
    const status = async () => JSON.parse((await run(['status', '--json'])).stdout)

    // init
    let r = await run(['init', '--main', repo.main])
    assert.equal(r.code, 0, r.stderr)
    assert.ok(readFileSync(join(repo.dir, '.git', 'info', 'exclude'), 'utf8').split('\n').includes('.ratchet/'))
    assert.equal(repo.rev('ratchet/integration'), head)
    assert.equal(repo.readState('config.json').verification.mode, 'off')
    assert.equal(repo.git('status', '--porcelain', '--untracked-files=all'), '')

    // goal approve: the template is refused, a real goal is pinned
    r = await run(['goal', 'approve'])
    assert.equal(r.code, 3)
    assert.match(r.stderr, /^ratchet: .*template/)
    assert.equal(existsSync(repo.state('goal.lock.json')), false)
    writeFileSync(repo.state('GOAL.md'), DEFAULT_GOAL)
    r = await run(['goal', 'approve'])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(repo.readState('goal.lock.json').sha256, createHash('sha256').update(DEFAULT_GOAL).digest('hex'))

    // The human edits config.json and seals it, as kit.configure does.
    const config = merge(merge(repo.readState('config.json'), FAST), {
      worktreeRoot: repo.work, project: { protected: ['test/**'] }, roles: { worker: ['w'] }, runners: { w: agent(repo, 'w', DO_TASK) },
    })
    writeFileSync(repo.state('config.json'), `${JSON.stringify(config, null, 2)}\n`)
    assert.equal((await run(['trust'])).code, 0)

    // task add: admitted, and rejected with exit 4
    r = await run(['task', 'add', '--id', 'A', '--title', 'task A', '--goal', 'src/A.txt exists', '--check', 'test -f src/A.txt', '--accept', 'src/A.txt exists', '--priority', '5'])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(repo.task('A').status, 'ready')
    assert.equal(repo.task('A').priority, 5)
    r = await run(['task', 'add', '--id', 'NOOP', '--title', 'nothing to do', '--goal', 'already true', '--check', 'test -f src/add.mjs'])
    assert.equal(r.code, 4)
    assert.equal(repo.task('NOOP').statusReason, 'check-passes-on-baseline')
    assert.ok(r.stdout.includes('check-passes-on-baseline'))

    // tick with a fake worker
    r = await run(['tick'])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(repo.task('A').status, 'accepted')
    assert.equal(counter(repo, 'w'), 1)
    assert.equal(repo.show('ratchet/integration', 'src/A.txt'), 'done')
    assert.ok(readFileSync(repo.state('CHECKPOINT.md'), 'utf8').includes('## Metrics'), 'the tick writes the checkpoint of the checkpoint module')

    // status --json
    const now = await status()
    assert.deepEqual(Object.keys(now).sort(), STATUS_KEYS)
    assert.equal(now.tick, 1)
    assert.deepEqual(now.tasks.accepted, ['A'])
    assert.deepEqual(now.tasks.rejected, ['NOOP'])
    assert.equal(now.integration, repo.rev('ratchet/integration'))

    // review
    r = await run(['review', 'list'])
    assert.equal(r.code, 0)
    assert.ok(r.stdout.includes('A') && r.stdout.includes('unverified'))
    assert.equal((await run(['review', 'ack', 'A'])).code, 0)
    assert.equal(repo.task('A').status, 'merged')
    assert.ok(!Number.isNaN(Date.parse(repo.task('A').review.ackedAt)))

    // pause and halt
    assert.equal((await run(['pause'])).code, 0)
    assert.ok((await status()).paused)
    assert.equal((await run(['tick'])).code, 2)
    assert.equal((await run(['resume'])).code, 0)
    assert.equal((await run(['halt', 'maintenance window'])).code, 0)
    assert.equal((await status()).halted.reason, 'maintenance window')
    assert.equal((await run(['tick'])).code, 2)
    assert.equal((await run(['unhalt'])).code, 0)
    assert.equal((await run(['tick'])).code, 0)
    assert.deepEqual(events(repo, 'sentinel.unexplained'), [], 'sentinels made by the CLI are explained')

    // exit codes
    assert.equal((await run(['frobnicate'])).code, 3)
    assert.equal((await run(['task', 'show', 'NOPE'])).code, 3)
    assert.equal((await run(['review', 'ack', 'A'])).code, 3, 'A is merged already: an illegal transition')
    r = await run(['status', '--json', '--bogus'])
    assert.equal(r.code, 3)
    assert.equal(JSON.parse(r.stdout).error.code, 'E_USAGE')
    assert.equal(r.signal, null)
  })
})

// ---------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------

suite('cli: arguments (section 11)', () => {
  test('options may come anywhere after the command, as "--name value" or "--name=value"; lists repeat', () => {
    const parsed = parseArgs(['task', 'add', '--repo', '/r', '--title', 'T', '--accept', 'one', '--goal=G = g', '--accept', 'two', '--check', '-f x', '--unprotected', '--json', '--wait=5', '--state', '/s'])
    assert.equal(parsed.command, 'task add')
    assert.deepEqual(parsed.options, { title: 'T', accept: ['one', 'two'], goal: 'G = g', check: '-f x', unprotected: true })
    // by and request: section 11.2; announce-lock: section 11.7.
    assert.deepEqual(parsed.globals, { repo: '/r', state: '/s', wait: '5', json: true, help: false, by: null, request: null, 'announce-lock': false })
    assert.deepEqual(parsed.args, [])
    const attributed = parseArgs(['note', '--by', 'ui:owner', 'hello', '--request=r-1'])
    assert.deepEqual([attributed.globals.by, attributed.globals.request, attributed.args], ['ui:owner', 'r-1', ['hello']])
  })

  test('every command group recognizes global options between words and preserves repeated list values', () => {
    for (const command of ['goal show', 'task add', 'review list', 'dsh setup', 'test-migration reconcile', 'command show', 'area list', 'tests list', 'config show']) {
      const [group, action] = command.split(' ')
      assert.equal(parseArgs([group, '--json', action]).command, command)
      assert.throws(() => parseArgs([group]), /needs a subcommand/)
    }
    const entries = Array.from({ length: 1_000 }, (_, i) => String(i))
    const parsed = parseArgs(['task', 'add', ...entries.map((item) => '--dep=' + item)])
    assert.deepEqual(parsed.options.dep, entries)
  })

  test('positional arguments are kept in order, and "--" ends option parsing', () => {
    assert.deepEqual(parseArgs(['decide', 'E0001', 'use the staging key', '--retry', '--repo', '/r']).args, ['E0001', 'use the staging key'])
    assert.deepEqual(parseArgs(['halt', '--', '--not-an-option', 'reason']).args, ['--not-an-option', 'reason'])
    assert.deepEqual(parseArgs(['--repo', '/r', 'task', 'show', 'T0001']).args, ['T0001'])
    assert.equal(parseArgs(['-h']).globals.help, true)
    assert.equal(parseArgs([]).command, null)
  })

  test('unknown commands, unknown options and missing values are usage errors', () => {
    const usage = (argv, pattern) => assert.throws(() => parseArgs(argv), (error) => error.code === 'E_USAGE' && pattern.test(error.message), argv.join(' '))
    usage(['frobnicate'], /unknown command "frobnicate"/)
    usage(['task', 'explode'], /unknown command "task explode"/)
    usage(['task'], /needs a subcommand/)
    usage(['status', '--bogus'], /unknown option --bogus for "status"/)
    usage(['status', '--title', 'x'], /unknown option --title/)
    usage(['--bogus', 'status'], /unknown option --bogus/)
    usage(['task', 'add', '--title'], /--title needs a value/)
    usage(['status', '--json=yes'], /--json takes no value/)
  })

  test('help, version, no command, wrong argument counts and a bad --wait', async () => {
    const repo = makeRepo({ files: FILES })
    let r = await cli(repo, ['help'], { where: [] })
    assert.equal(r.code, 0)
    assert.equal(r.stdout, USAGE)
    assert.equal(EXIT_IN_HANDS, 6)
    assert.ok(r.stdout.includes(`${EXIT_IN_HANDS} still pending. Check "ratchet command show <request>" before retrying.`))
    for (const command of ['init', 'goal approve', 'task add', 'task import', 'task drop-check', 'plan', 'tick', 'run', 'status', 'metrics', 'digest', 'review ack', 'escalations', 'decide', 'pause', 'resume', 'halt', 'unhalt', 'canary', 'sync', 'trust', 'doctor', 'gc', 'timer print', 'dsh setup']) {
      assert.ok(USAGE.includes(command), `the help names ${command}`)
    }
    assert.equal((await cli(repo, ['status', '--help'])).stdout, USAGE)
    r = await cli(repo, ['version'], { where: [] })
    assert.equal(r.code, 0)
    assert.equal(r.stdout, versionSnapshot().text)

    r = await cli(repo, [], { where: [] })
    assert.equal(r.code, 3)
    assert.ok(r.stderr.includes('usage: ratchet'))
    assert.equal(r.stdout, '')

    assert.equal((await cli(repo, ['task', 'show'])).code, 3)
    assert.equal((await cli(repo, ['status', 'extra'])).code, 3)
    assert.equal((await cli(repo, ['task', 'drop-check', 'only-one'])).code, 3)
    for (const wait of ['soon', '-1', '']) {
      r = await cli(repo, ['status', '--wait', wait])
      assert.equal(r.code, 3, `--wait ${JSON.stringify(wait)}`)
      assert.match(r.stderr, /--wait/)
    }
    // Without --wait a command waits as long as a tick can hold the lock: its window, one late attempt and 5 minutes.
    assert.equal(defaultWaitSeconds({ tick: { maxSeconds: 3300 }, limits: { attemptSeconds: 2700 } }), 6300)
    assert.equal(defaultWaitSeconds({ tick: { maxSeconds: 1 }, limits: { attemptSeconds: 1 } }), 302)
  })

  test('with --json a refusal is one JSON document on stdout, and the message still goes to stderr', async () => {
    const repo = makeRepo({ files: FILES })
    const r = await json(repo, ['status'])
    assert.equal(r.code, 3)
    assert.deepEqual(Object.keys(r.value), ['error'])
    assert.equal(r.value.error.code, 'E_PRECONDITION_NOT_INITIALISED')
    assert.match(r.value.error.message, /ratchet init/)
    assert.match(r.stderr, /^ratchet: .*ratchet init/)
  })

  test('a directory that is not a git repository is refused', async () => {
    const dir = tmp('ratchet-plain-')
    const r = await cli({ dir }, ['status'])
    assert.equal(r.code, 3)
    assert.match(r.stderr, /not a git repository/)
    assert.equal(existsSync(join(dir, '.ratchet')), false)
  })
})

// ---------------------------------------------------------------------------------------------
// init and goal approve
// ---------------------------------------------------------------------------------------------

suite('cli: init (sections 2 and 11)', () => {
  test('creates the state directory, config, goal template, integration branch and git exclude, without touching a tracked file', async () => {
    const repo = makeRepo({ files: FILES })
    const head = repo.rev('HEAD')
    const index = repo.git('ls-files', '-s')
    const r = expectCode(await json(repo, ['init', '--main', repo.main]), 0, 'init')
    assert.deepEqual(r.value.created, ['config.json', 'GOAL.md', '.git/info/exclude', 'ratchet/integration', 'state.json'])

    const config = repo.readState('config.json')
    assert.equal(config.version, 1)
    assert.equal(config.mainBranch, repo.main)
    assert.equal(config.verification.mode, 'off')
    assert.deepEqual(config.roles, { worker: [], planner: null, verifier: null, auditor: null, coach: null, manager: null })
    assert.equal(readFileSync(repo.state('GOAL.md'), 'utf8'), GOAL_TEMPLATE)
    assert.equal(repo.rev('ratchet/integration'), head)
    assert.equal(repo.readState('state.json').integration, head)
    assert.equal(readFileSync(join(repo.dir, '.git', 'info', 'exclude'), 'utf8').split('\n').filter((line) => line.trim() === '.ratchet/').length, 1)

    assert.equal(repo.git('status', '--porcelain', '--untracked-files=all'), '')
    assert.equal(repo.git('ls-files', '-s'), index)
    assert.equal(repo.rev('HEAD'), head)
    assert.equal(repo.exists('.gitignore'), false)
    assert.deepEqual(actions(repo), ['init'])
    assert.equal(existsSync(repo.state('lock')), false, 'the lock is released')
    assert.equal((await cli(repo, ['status'])).code, 0, 'the written configuration validates')
  })

  test('is idempotent, and never moves the integration branch', async () => {
    const repo = makeRepo({ files: FILES })
    expectCode(await cli(repo, ['init', '--main', repo.main]), 0)
    const before = snapshot(repo)
    const exclude = readFileSync(join(repo.dir, '.git', 'info', 'exclude'), 'utf8')
    const integration = repo.rev('ratchet/integration')

    const again = expectCode(await json(repo, ['init', '--main', repo.main]), 0)
    assert.deepEqual(again.value.created, [])
    assert.deepEqual(snapshot(repo), before, 'a second init changes nothing, not even the journal')
    assert.equal(readFileSync(join(repo.dir, '.git', 'info', 'exclude'), 'utf8'), exclude)

    repo.write('src/extra.mjs', 'export const extra = 1\n')
    repo.commit('human change on main')
    expectCode(await cli(repo, ['init']), 0)
    assert.equal(repo.rev('ratchet/integration'), integration, 'only the supervisor advances integration')
    assert.deepEqual(snapshot(repo), before)

    // A goal the human has written is never replaced by the template, and an exclude line that was removed comes back.
    writeFileSync(repo.state('GOAL.md'), '# Goal\n\nMine.\n')
    writeFileSync(join(repo.dir, '.git', 'info', 'exclude'), '# nothing\n')
    const repaired = expectCode(await json(repo, ['init']), 0)
    assert.deepEqual(repaired.value.created, ['.git/info/exclude'])
    assert.equal(readFileSync(repo.state('GOAL.md'), 'utf8'), '# Goal\n\nMine.\n')
    assert.equal(readFileSync(join(repo.dir, '.git', 'info', 'exclude'), 'utf8'), '# nothing\n.ratchet/\n')
  })

  test('--main names the branch; a branch that does not exist is refused before anything is created', async () => {
    const trunk = makeRepo({ files: FILES, main: 'trunk' })
    expectCode(await cli(trunk, ['init', '--main', 'trunk']), 0)
    assert.equal(trunk.readState('config.json').mainBranch, 'trunk')
    assert.equal(trunk.rev('ratchet/integration'), trunk.rev('trunk'))

    const repo = makeRepo({ files: FILES, main: 'trunk' })
    const r = await cli(repo, ['init'])
    assert.equal(r.code, 3)
    assert.match(r.stderr, /branch main does not exist.*--main/)
    assert.equal(existsSync(repo.state()), false, 'nothing was created')
    assert.equal(repo.rev('ratchet/integration'), null)
    assert.equal((await cli(repo, ['init', '--main', 'bad..name'])).code, 3)
    assert.equal(existsSync(repo.state()), false)
  })

  test('--state and RATCHET_STATE move the state directory; the exclude entry follows it', async () => {
    const inside = makeRepo({ files: FILES })
    const where = ['--repo', inside.dir, '--state', join(inside.dir, 'ops', 'ratchet state')]
    expectCode(await cli(inside, ['init', '--main', inside.main], { where }), 0)
    assert.ok(existsSync(join(inside.dir, 'ops', 'ratchet state', 'config.json')))
    assert.equal(existsSync(inside.state()), false)
    assert.ok(readFileSync(join(inside.dir, '.git', 'info', 'exclude'), 'utf8').split('\n').includes('/ops/ratchet state/'))
    assert.equal(inside.git('status', '--porcelain', '--untracked-files=all'), '')
    assert.equal((await cli(inside, ['status'], { where })).code, 0)
    assert.equal((await cli(inside, ['status'])).code, 3, 'the default state directory holds no project')

    const outside = makeRepo({ files: FILES })
    const state = join(tmp('ratchet-state-'), 'state')
    expectCode(await cli(outside, ['init', '--main', outside.main], { env: { RATCHET_STATE: state } }), 0)
    assert.ok(existsSync(join(state, 'config.json')))
    const exclude = join(outside.dir, '.git', 'info', 'exclude')
    assert.ok(!existsSync(exclude) || !readFileSync(exclude, 'utf8').includes('ratchet'), 'a state directory outside the repository needs no exclude')
    assert.equal((await json(outside, ['status'], { env: { RATCHET_STATE: state } })).value.tick, 0)
  })

  test('init does not recreate an integration branch that the state says existed', async () => {
    const repo = makeRepo({ files: FILES })
    expectCode(await cli(repo, ['init', '--main', repo.main]), 0)
    const tip = repo.rev('ratchet/integration')
    repo.git('update-ref', '-d', 'refs/heads/ratchet/integration')
    const r = await refused(repo, ['init'])
    assert.ok(r.stderr.includes(tip), 'the refusal says where the branch was')
    assert.equal(repo.rev('ratchet/integration'), null)
  })
})

suite('cli: goal approve (sections 8.1 and 11)', () => {
  test('refuses the template, an empty goal and a goal longer than brief.goalMaxChars; pins the hash of one that fits', async () => {
    const repo = makeRepo({ files: FILES })
    expectCode(await cli(repo, ['init', '--main', repo.main]), 0)
    assert.equal(isGoalTemplate(GOAL_TEMPLATE), true)
    assert.equal(isGoalTemplate(DEFAULT_GOAL), false)

    assert.match((await refused(repo, ['goal', 'approve'])).stderr, /template/)
    writeFileSync(repo.state('GOAL.md'), `# Goal\n\nMostly mine.\n\n${GOAL_TEMPLATE_MARKER}: left behind -->\n`)
    assert.match((await refused(repo, ['goal', 'approve'])).stderr, /template/)
    writeFileSync(repo.state('GOAL.md'), '  \n\n')
    assert.match((await refused(repo, ['goal', 'approve'])).stderr, /empty/)
    const head = '# Goal\n\nKeep the example library correct and tested.\n\n'
    const sized = (n) => `${head}${'x'.repeat(n - head.length - 1)}\n`
    writeFileSync(repo.state('GOAL.md'), sized(4001))
    assert.match((await refused(repo, ['goal', 'approve'])).stderr, /4001 characters.*goalMaxChars \(4000\)/)
    assert.equal(existsSync(repo.state('goal.lock.json')), false)

    const fits = sized(4000)
    writeFileSync(repo.state('GOAL.md'), fits)
    const r = expectCode(await json(repo, ['goal', 'approve']), 0)
    const lock = repo.readState('goal.lock.json')
    assert.equal(lock.sha256, createHash('sha256').update(fits).digest('hex'))
    assert.ok(!Number.isNaN(Date.parse(lock.approvedAt)))
    assert.deepEqual(Object.keys(lock).sort(), ['approvedAt', 'sha256'])
    assert.equal(r.value.changed, true)
    assert.ok(actions(repo).includes('goal.approve'))
    assert.equal((await context(repo)).integrity.verify().ok, true, 'goal.lock.json is sealed')
  })

  test('approving the same goal again changes nothing; a new goal resets goalMet and goalCheckedCommit', async () => {
    const repo = await setup()
    const lock = readFileSync(repo.state('goal.lock.json'), 'utf8')
    const same = expectCode(await json(repo, ['goal', 'approve']), 0)
    assert.equal(same.value.changed, false)
    assert.equal(readFileSync(repo.state('goal.lock.json'), 'utf8'), lock)

    const ctx = await context(repo)
    updateState(ctx, (state) => {
      state.goalMet = { at: ctx.clock.iso(), commit: state.integration }
      state.goalCheckedCommit = state.integration
    })
    writeFileSync(repo.state('GOAL.md'), `${DEFAULT_GOAL}\n- And one more thing.\n`)
    expectCode(await cli(repo, ['goal', 'approve']), 0)
    const state = repo.readState('state.json')
    assert.equal(state.goalMet, null)
    assert.equal(state.goalCheckedCommit, null)
    assert.notEqual(readFileSync(repo.state('goal.lock.json'), 'utf8'), lock)
  })

  test('without GOAL.md there is nothing to approve', async () => {
    const repo = makeRepo({ files: FILES })
    expectCode(await cli(repo, ['init', '--main', repo.main]), 0)
    rmSync(repo.state('GOAL.md'))
    assert.match((await refused(repo, ['goal', 'approve'])).stderr, /does not exist/)
  })
})

// ---------------------------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------------------------

suite('cli: task add, import, list, show (sections 7.1 and 11)', () => {
  test('task add builds the record from its flags, runs the contract gate and journals the human action', async () => {
    const repo = await setup()
    await addTask(repo, 'DEP')
    const r = expectCode(await json(repo, [
      'task', 'add', '--id', 'My-task_1', '--title', 'Add the widget', '--goal', 'src/widget.txt exists', '--check', 'test -f src/widget.txt',
      '--accept', 'src/widget.txt exists', '--accept', 'nothing else changes', '--protect', 'docs/**', '--scope', 'src/**', '--dep', 'DEP', '--priority', '7', '--timeout', '45',
    ]), 0)
    assert.deepEqual(r.value.tasks, [{ taskId: 'My-task_1', admitted: true, result: 'admitted', detail: '', status: 'ready' }])
    const task = repo.task('My-task_1')
    assert.equal(task.title, 'Add the widget')
    assert.equal(task.goal, 'src/widget.txt exists')
    assert.equal(task.priority, 7)
    assert.deepEqual(task.acceptance, ['src/widget.txt exists', 'nothing else changes'])
    assert.deepEqual(task.check, { cmd: 'test -f src/widget.txt', timeoutSec: 45 })
    assert.deepEqual(task.protected, ['docs/**'])
    assert.deepEqual(task.scope, ['src/**'])
    assert.deepEqual(task.deps, ['DEP'])
    assert.equal(task.origin, 'human')
    assert.equal(task.status, 'ready')
    assert.ok(events(repo, 'human.action').some((event) => event.action === 'task.add' && event.taskIds.includes('My-task_1')))
    assert.ok(events(repo, 'task.contract').some((event) => event.taskId === 'My-task_1' && event.result === 'admitted'))

    const auto = expectCode(await json(repo, ['task', 'add', '--title', 'Auto id', '--goal', 'src/auto.txt exists', '--check', 'test -f src/auto.txt']), 0)
    assert.match(auto.value.tasks[0].taskId, /^T\d{4}$/)
    assert.equal(repo.task(auto.value.tasks[0].taskId).check.timeoutSec, 300)
    assert.equal(existsSync(repo.state('lock')), false)
  })

  test('a task the contract gate refuses is stored as rejected and the command exits 4', async () => {
    const repo = await setup({ config: { project: { protected: [] } } })
    let r = await json(repo, ['task', 'add', '--id', 'U1', '--title', 'unguarded', '--goal', 'src/u.txt exists', '--check', 'test -f src/u.txt'])
    assert.equal(r.code, 4)
    assert.equal(r.value.tasks[0].result, 'check-unprotected')
    assert.equal(repo.task('U1').status, 'rejected')
    assert.equal(repo.task('U1').statusReason, 'check-unprotected')

    r = expectCode(await cli(repo, ['task', 'add', '--id', 'U2', '--title', 'unguarded', '--goal', 'src/u.txt exists', '--check', 'test -f src/u.txt', '--unprotected']), 0)
    assert.equal(repo.task('U2').status, 'ready')
    assert.ok(repo.task('U2').flags.includes('self-graded'))

    r = await cli(repo, ['task', 'add', '--id', 'DEAD', '--title', 'bad dep', '--goal', 'g', '--check', 'test -f src/x.txt', '--unprotected', '--dep', 'NO-SUCH-TASK'])
    assert.equal(r.code, 4)
    assert.equal(repo.task('DEAD').statusReason, 'invalid')
    assert.ok(r.stdout.includes('DEAD: rejected (invalid)'))
  })

  test('a human task whose dependency was rejected is admitted (ready); the next tick blocks it with one escalation (sections 6.2 and 7.1)', async () => {
    const repo = await setup()
    assert.equal((await cli(repo, ['task', 'add', '--id', 'R', '--title', 'nothing to do', '--goal', 'already true', '--check', 'test -f src/add.mjs'])).code, 4)
    assert.equal(repo.task('R').status, 'rejected')
    // A dead dependency is not one of the admission rules of section 7.1: the task is admitted, and a
    // human task that is admitted is ready at once.
    const added = await json(repo, ['task', 'add', '--id', 'B', '--title', 'task B', '--goal', 'g', '--check', 'test -f src/B.txt', '--dep', 'R'])
    assert.equal(added.code, 0, added.stderr)
    assert.equal(added.value.tasks[0].result, 'admitted')
    assert.equal(repo.task('B').status, 'ready')

    expectCode(await cli(repo, ['tick']), 0)
    const task = repo.task('B')
    assert.deepEqual([task.status, task.statusReason, task.attempts.length], ['blocked', 'dependency-rejected', 0])
    assert.equal(counter(repo, 'w'), 0, 'no worker ran')
    assert.equal(repo.escalations().filter((entry) => entry.taskId === 'B').length, 1)
    expectCode(await cli(repo, ['tick']), 0)
    assert.equal(repo.escalations().filter((entry) => entry.taskId === 'B').length, 1, 'still one escalation after another tick')

    // decide --retry runs it without the dead dependency instead of blocking it again on the next tick.
    const escalation = repo.escalations().find((entry) => entry.taskId === 'B')
    assert.match(escalation.recommendation, /--retry runs this task without the dead dependencies/)
    const decided = await json(repo, ['decide', escalation.id, 'run it without R', '--retry'])
    assert.equal(decided.code, 0, decided.stderr)
    assert.deepEqual(decided.value.droppedDeps, ['R'])
    assert.deepEqual([repo.task('B').status, repo.task('B').deps], ['ready', []])
    expectCode(await cli(repo, ['tick']), 0)
    assert.equal(repo.escalations().filter((entry) => entry.taskId === 'B').length, 1, 'no new escalation: the task ran')
    assert.equal(repo.task('B').attempts.length, 1)
  })

  test('task add refuses bad arguments with exit 3 and stores nothing', async () => {
    const repo = await setup()
    await addTask(repo, 'A')
    const base = ['--title', 't', '--goal', 'g', '--check', 'test -f src/x.txt']
    assert.match((await refused(repo, ['task', 'add', '--title', 'no goal and no check'])).stderr, /needs --goal/)
    assert.match((await refused(repo, ['task', 'add', '--title', 't', '--goal', 'g'])).stderr, /needs --check/)
    assert.match((await refused(repo, ['task', 'add', '--title', '  ', '--goal', 'g', '--check', 'c'])).stderr, /needs --title/)
    assert.match((await refused(repo, ['task', 'add', ...base, '--priority', 'high'])).stderr, /--priority/)
    assert.match((await refused(repo, ['task', 'add', ...base, '--timeout', '0'])).stderr, /--timeout/)
    await refused(repo, ['task', 'add', ...base, '--id', 'A'])
    await refused(repo, ['task', 'add', ...base, '--id', 'not a valid id'])
    await refused(repo, ['task', 'add', ...base, '--contract-ref', 'no-such-ref'])
    await refused(repo, ['task', 'add', ...base, '--bogus'])
    assert.deepEqual(repo.tasks().map((task) => task.id), ['A'])
  })

  test('--contract-ref takes the files a commit adds relative to integration as the contract', async () => {
    const repo = await setup()
    repo.git('checkout', '-q', '-b', 'contract')
    repo.write('test/widget.check.sh', 'test -f src/widget.txt\n')
    const commit = repo.commit('the check of the widget task')
    repo.git('checkout', '-q', repo.main)
    expectCode(await cli(repo, ['task', 'add', '--id', 'W', '--title', 'widget', '--goal', 'src/widget.txt exists', '--check', 'sh test/widget.check.sh', '--contract-ref', commit]), 0)
    const task = repo.task('W')
    assert.deepEqual(task.contract.files, ['test/widget.check.sh'])
    assert.equal(repo.rev('ratchet/contract/W'), repo.rev(task.contract.commit))
    assert.equal(task.status, 'ready')
  })

  test('task import creates tasks from a JSON array; a rejected one makes it exit 4; a bad file is refused', async () => {
    const repo = await setup()
    const good = join(repo.aux, 'good.json')
    writeFileSync(good, JSON.stringify([
      { id: 'IMP1', title: 'import one', goal: 'src/IMP1.txt exists', check: { cmd: 'test -f src/IMP1.txt', timeoutSec: 30 }, priority: 7, scope: ['src/**'] },
      { title: 'import two', goal: 'src/two.txt exists', check: { cmd: 'test -f src/two.txt' } },
    ]))
    const r = expectCode(await json(repo, ['task', 'import', good]), 0)
    assert.equal(r.value.tasks.length, 2)
    assert.equal(repo.task('IMP1').status, 'ready')
    assert.equal(repo.task('IMP1').priority, 7)
    assert.equal(repo.task(r.value.tasks[1].taskId).title, 'import two')
    assert.ok(events(repo, 'human.action').some((event) => event.action === 'task.import' && event.taskIds.length === 2))

    const mixed = join(repo.aux, 'mixed.json')
    writeFileSync(mixed, JSON.stringify([
      { id: 'IMP3', title: 'three', goal: 'src/IMP3.txt exists', check: { cmd: 'test -f src/IMP3.txt' } },
      { id: 'IMP4', title: 'four', goal: 'already true', check: { cmd: 'test -f src/add.mjs' } },
    ]))
    assert.equal((await cli(repo, ['task', 'import', 'mixed.json'], { cwd: repo.aux })).code, 4, 'a relative path is resolved against the caller\'s directory')
    assert.equal(repo.task('IMP3').status, 'ready')
    assert.equal(repo.task('IMP4').status, 'rejected')

    writeFileSync(join(repo.aux, 'object.json'), '{ "id": "X" }')
    writeFileSync(join(repo.aux, 'broken.json'), '[ {')
    writeFileSync(join(repo.aux, 'taken.json'), JSON.stringify([{ id: 'IMP1', title: 't', goal: 'g', check: { cmd: 'c' } }]))
    for (const file of ['object.json', 'broken.json', 'taken.json', 'missing.json']) await refused(repo, ['task', 'import', join(repo.aux, file)])
    writeFileSync(join(repo.aux, 'empty.json'), '[]')
    expectCode(await cli(repo, ['task', 'import', join(repo.aux, 'empty.json')]), 0)
  })

  test('task list and task show read the ledger and change nothing', async () => {
    const repo = await setup()
    await addTask(repo, 'LIST-ONE')
    await addTask(repo, 'LIST-TWO', ['--priority', '1'])
    await cli(repo, ['task', 'add', '--id', 'NOOP', '--title', 'nothing', '--goal', 'g', '--check', 'true'])
    const before = snapshot(repo)

    const list = expectCode(await cli(repo, ['task', 'list']), 0)
    assert.ok(list.stdout.includes('LIST-ONE') && list.stdout.includes('LIST-TWO') && list.stdout.includes('NOOP'))
    assert.ok(list.stdout.indexOf('LIST-TWO') < list.stdout.indexOf('LIST-ONE'), 'tasks are listed in dispatch order')
    const listed = (await json(repo, ['task', 'list'])).value.tasks
    assert.deepEqual(listed.map((task) => task.id), ['LIST-TWO', 'LIST-ONE', 'NOOP'])
    assert.deepEqual((await json(repo, ['task', 'list', '--status', 'rejected'])).value.tasks.map((task) => task.id), ['NOOP'])
    assert.deepEqual((await json(repo, ['task', 'list', '--status', 'ready', '--status', 'rejected'])).value.tasks.length, 3)
    assert.equal((await cli(repo, ['task', 'list', '--status', 'finished'])).code, 3)

    const show = expectCode(await cli(repo, ['task', 'show', 'LIST-ONE']), 0)
    assert.ok(show.stdout.includes('LIST-ONE: task LIST-ONE'))
    assert.ok(show.stdout.includes('status: ready'))
    assert.ok(show.stdout.includes('check: test -f src/LIST-ONE.txt'))
    assert.ok(!show.stdout.includes('LIST-TWO'))
    assert.deepEqual((await json(repo, ['task', 'show', 'LIST-ONE'])).value, repo.task('LIST-ONE'))

    assert.equal((await cli(repo, ['task', 'show', 'NOPE'])).code, 3)
    assert.deepEqual(snapshot(repo), before, 'reading does not change the state directory')
  })
})

suite('cli: tick, status, metrics, digest, review (sections 6.1, 10 and 11)', () => {
  test('tick runs an attempt with the fake worker; status --json has exactly the documented keys; metrics and digest report it', async () => {
    const repo = await setup()
    let status = (await json(repo, ['status'])).value
    assert.deepEqual(Object.keys(status).sort(), STATUS_KEYS)
    assert.equal(status.tick, 0)
    assert.equal(status.halted, null)
    assert.equal(status.paused, false)
    assert.deepEqual(status.holds, [])
    assert.deepEqual(status.escalations, [])
    assert.equal(status.canary, null)
    assert.equal(status.goalMet, null)
    assert.deepEqual(Object.keys(status.tasks), TASK_STATUSES)
    assert.deepEqual(Object.keys(status.budget).sort(), ['day', 'frontierCalls', 'frontierUsd'])

    const idle = expectCode(await json(repo, ['tick']), 0, 'tick')
    assert.deepEqual(idle.value, { exit: 0, tick: 1, result: 'idle' })
    await addTask(repo, 'A')
    await addTask(repo, 'B')
    const ran = expectCode(await cli(repo, ['tick']), 0, 'tick')
    assert.match(ran.stdout, /^tick 2: 2 attempt\(s\)\n$/)
    assert.equal(repo.task('A').status, 'accepted')
    assert.equal(repo.task('B').status, 'accepted')
    assert.equal(prompts(repo, 'w').length, 2)

    status = (await json(repo, ['status'])).value
    assert.deepEqual(Object.keys(status).sort(), STATUS_KEYS)
    assert.equal(status.tick, 2)
    assert.deepEqual(status.tasks.accepted, ['A', 'B'])
    assert.equal(status.integration, repo.rev('ratchet/integration'))
    assert.deepEqual(status, statusDocument(await context(repo)))
    const text = (await cli(repo, ['status'])).stdout
    assert.ok(text.includes('tick 2') && text.includes('accepted 2') && text.includes('lock: free'))

    const checkpoint = readFileSync(repo.state('CHECKPOINT.md'), 'utf8')
    assert.ok(checkpoint.includes('## Metrics') && checkpoint.includes('falseDoneRate') && checkpoint.includes('- accepted (2): A, B'))

    const metrics = (await json(repo, ['metrics'])).value
    assert.equal(metrics.allTime.attempts, 2)
    assert.equal(metrics.allTime.accepted, 2)
    assert.equal(metrics.allTime.acceptRate, 1)
    assert.equal(metrics.last24h.attempts, 2)
    assert.equal(metrics.allTime.churnRatio, 0)
    assert.equal(metrics.allTime.netLinesPerAccepted, 1)
    assert.deepEqual(metrics.humanQueue, { awaitingReview: 2, openEscalations: 0 })
    assert.ok((await cli(repo, ['metrics'])).stdout.includes('- acceptRate: 1 | 1'))

    const digest = expectCode(await cli(repo, ['digest']), 0)
    assert.ok(digest.stdout.length <= 1501)
    assert.ok(digest.stdout.includes('Awaiting review (2') && digest.stdout.includes('unverified (2): A, B'))
    const asJson = (await json(repo, ['digest'])).value
    assert.equal(asJson.chars, asJson.digest.length)
    assert.ok(asJson.chars <= 1500)
  })

  test('review list shows accepted work with its flags; review ack sets review.ackedAt and status merged', async () => {
    const repo = await setup()
    assert.ok((await cli(repo, ['review', 'list'])).stdout.includes('no accepted task'))
    await addTask(repo, 'A')
    await addTask(repo, 'B')
    await addTask(repo, 'C')
    expectCode(await cli(repo, ['tick']), 0)

    const list = (await json(repo, ['review', 'list'])).value.tasks
    assert.deepEqual(list.map((task) => task.id), ['A', 'B', 'C'])
    assert.deepEqual(list[0].flags, ['unverified'])
    assert.equal(list[0].accepted.commit, repo.task('A').accepted.commit)
    assert.equal(repo.rev(list[0].branch), repo.task('A').accepted.commit)
    const bounded = expectCode(await json(repo, ['review', 'list', '--limit', '1']), 0).value
    assert.equal(bounded.total, 3)
    assert.equal(bounded.remaining, 2)
    assert.deepEqual(bounded.tasks.map((task) => task.id), ['A'])
    await refused(repo, ['review', 'list', '--limit', '0'])
    await refused(repo, ['review', 'list', '--limit', '101'])
    await refused(repo, ['review', 'ack', 'A', '--evidence', 'Inspected the diff'])
    await refused(repo, ['review', 'ack', 'A', '--commit', '0'.repeat(40), '--evidence', 'Inspected the diff'])
    await refused(repo, ['review', 'ack', 'A', 'B', '--commit', repo.task('A').accepted.commit, '--evidence', 'Inspected the diff'])

    await refused(repo, ['review', 'ack', 'nope'])
    await refused(repo, ['review', 'ack', 'A', 'nope'])
    await refused(repo, ['review', 'ack'])
    await refused(repo, ['review', 'ack', 'A', '--all'])
    assert.equal(repo.task('A').status, 'accepted', 'nothing is acknowledged when one id is refused')

    const acceptedCommit = repo.task('A').accepted.commit
    expectCode(await cli(repo, ['review', 'ack', 'A', '--commit', acceptedCommit, '--evidence', 'Inspected the diff and gate receipt']), 0)
    assert.equal(repo.task('A').review.commit, acceptedCommit)
    assert.equal(repo.task('A').review.evidence, 'Inspected the diff and gate receipt')
    const recorded = events(repo, 'human.action').find((event) => event.action === 'review.ack')
    assert.equal(recorded.commit, acceptedCommit)
    assert.equal(recorded.evidence, 'Inspected the diff and gate receipt')
    assert.equal(repo.task('A').status, 'merged')
    assert.equal(repo.task('A').statusReason, 'human-ack')
    assert.ok(!Number.isNaN(Date.parse(repo.task('A').review.ackedAt)))
    await refused(repo, ['review', 'ack', 'A'])

    const all = expectCode(await json(repo, ['review', 'ack', '--all']), 0)
    assert.deepEqual(all.value.acked, ['B', 'C'])
    assert.equal(repo.task('C').status, 'merged')
    assert.deepEqual(actions(repo).filter((action) => action === 'review.ack').length, 2)
    assert.deepEqual((await json(repo, ['review', 'ack', '--all'])).value.acked, [])
  })

  test('tick refuses a project that cannot run (exit 3) before taking the lock', async () => {
    const repo = makeRepo({ files: FILES })
    expectCode(await cli(repo, ['init', '--main', repo.main]), 0)
    assert.match((await refused(repo, ['tick'])).stderr, /roles\.worker is empty/)
    await configure(repo, { worktreeRoot: repo.work, roles: { worker: ['w'] }, runners: { w: agent(repo, 'w', IDLE) } })
    assert.match((await refused(repo, ['tick'])).stderr, /goal approve/)
    assert.match((await refused(repo, ['run', '--ticks', '1'])).stderr, /goal approve/)
  })

  test('run loops ticks: --ticks bounds it, and it stops at the first tick that exits non-zero', async () => {
    const repo = await setup()
    await addTask(repo, 'A')
    const two = expectCode(await json(repo, ['run', '--ticks', '2', '--interval', '0']), 0, 'run')
    assert.equal(two.value.ticks, 2)
    assert.equal(two.value.exit, 0)
    assert.equal(two.value.last.result, 'idle')
    assert.equal(repo.readState('state.json').tick, 2)
    assert.equal(repo.task('A').status, 'accepted')

    expectCode(await cli(repo, ['halt', 'stop here']), 0)
    const halted = await cli(repo, ['run', '--ticks', '5', '--interval', '0'])
    assert.equal(halted.code, 2)
    assert.equal(repo.readState('state.json').tick, 3, 'the loop ended at the first skipped tick')
    assert.match(halted.stdout, /tick 3: skipped, the supervisor is halted/)
    for (const bad of [['--ticks', '0'], ['--ticks', '1.5'], ['--interval', '-1'], ['--ticks', 'many']]) assert.equal((await cli(repo, ['run', ...bad])).code, 3, bad.join(' '))
  })
})

// ---------------------------------------------------------------------------------------------
// Escalations, decisions, and the task commands a human answers with
// ---------------------------------------------------------------------------------------------

suite('cli: escalations, decide, task retry and reject (sections 9.7 and 11)', () => {
  test('escalations lists open questions; decide resolves one and appends the ruling to DECISIONS.md', async () => {
    const repo = await setup({ agents: { w: BLOCKED } })
    await addTask(repo, 'A', ['--priority', '1'])
    await addTask(repo, 'B', ['--priority', '2'])
    expectCode(await cli(repo, ['tick']), 0)
    const [forA, forB] = ['A', 'B'].map((id) => openEscalations(repo).find((entry) => entry.taskId === id))
    assert.ok(forA && forB)

    const listing = expectCode(await cli(repo, ['escalations']), 0)
    assert.ok(listing.stdout.includes(forA.id) && listing.stdout.includes(forB.id) && listing.stdout.includes('ZZ-BLOCKER'))
    assert.deepEqual((await json(repo, ['escalations'])).value.escalations.map((entry) => entry.id), [forA.id, forB.id])
    const one = expectCode(await cli(repo, ['escalations', forA.id]), 0)
    assert.ok(one.stdout.includes('ZZ-REQUEST') && one.stdout.includes('recommendation:') && !one.stdout.includes(forB.id))
    assert.deepEqual((await json(repo, ['escalations', forA.id])).value, forA)
    assert.equal((await cli(repo, ['escalations', 'E9999'])).code, 3)
    assert.deepEqual((await json(repo, ['status'])).value.escalations, [forA.id, forB.id])

    await refused(repo, ['decide', 'E9999', 'no such escalation'])
    await refused(repo, ['decide', forA.id])
    await refused(repo, ['decide', forA.id, '   '])
    await refused(repo, ['decide', forA.id, 'both', '--retry', '--supersede'])

    const first = expectCode(await json(repo, ['decide', forA.id, 'ZZ-RULING-ONE', 'use', 'the', 'staging', 'credentials']), 0)
    assert.equal(first.value.escalation.status, 'resolved')
    assert.equal(first.value.escalation.answer, 'ZZ-RULING-ONE use the staging credentials', 'an unquoted answer is joined')
    assert.equal(first.value.action, null)
    assert.equal(repo.task('A').status, 'blocked', 'without --retry the task stays where it is')
    assert.equal(repo.readState('escalations', `${forA.id}.json`).status, 'resolved')
    assert.deepEqual((await json(repo, ['status'])).value.escalations, [forB.id])
    await refused(repo, ['decide', forA.id, 'again'])

    expectCode(await cli(repo, ['decide', forB.id, 'ZZ-RULING-TWO not worth doing', '--supersede']), 0)
    assert.equal(repo.task('B').status, 'superseded')
    const decisions = readFileSync(repo.state('DECISIONS.md'), 'utf8')
    assert.ok(decisions.indexOf('ZZ-RULING-ONE') >= 0 && decisions.indexOf('ZZ-RULING-TWO') > decisions.indexOf('ZZ-RULING-ONE'))
    assert.match(decisions, /\d{4}-\d{2}-\d{2}/)
    assert.deepEqual(actions(repo).filter((action) => action === 'decide').length, 2)
    assert.ok((await cli(repo, ['escalations'])).stdout.includes('no open escalations'))
    assert.equal((await json(repo, ['escalations', '--all'])).value.escalations.length, 2)
    assert.equal((await context(repo)).integrity.verify().ok, true)
  })

  test('decide --retry returns the task to ready, and the next brief carries the ruling', async () => {
    const repo = await setup({ agents: { w: "const call = bump()\nif (call === 1) report({ status: 'blocked', blocker: 'ZZ-BLOCKER which file?' })\nelse write('src/A.txt', 'done')" } })
    await addTask(repo, 'A')
    expectCode(await cli(repo, ['tick']), 0)
    const [escalation] = openEscalations(repo, 'task-blocked')
    const r = expectCode(await json(repo, ['decide', escalation.id, 'ZZ-RULING name the file src/A.txt', '--retry']), 0)
    assert.equal(r.value.action, 'retry')
    assert.equal(r.value.task.status, 'ready')
    assert.equal(repo.task('A').blockedBumped, false)
    expectCode(await cli(repo, ['tick']), 0)
    assert.equal(repo.task('A').status, 'accepted')
    assert.ok(prompts(repo, 'w')[1].prompt.includes('ZZ-RULING name the file src/A.txt'))
  })

  test('task retry and task reject: legal transitions only, counters reset, and open questions are pointed out', async () => {
    const repo = await setup({ agents: { w: IDLE }, config: { attempts: { perTier: 2 }, tick: { maxAttempts: 4 } } })
    await addTask(repo, 'A')
    await addTask(repo, 'B')
    await refused(repo, ['task', 'retry', 'A'])
    await refused(repo, ['task', 'retry', 'NOPE'])
    await refused(repo, ['task', 'reject', 'NOPE'])
    await refused(repo, ['task', 'reject'])

    const rejected = expectCode(await json(repo, ['task', 'reject', 'B']), 0)
    assert.equal(rejected.value.task.status, 'superseded')
    assert.equal(repo.task('B').statusReason, 'human-reject')
    const change = events(repo, 'task.status').find((event) => event.taskId === 'B' && event.to === 'superseded')
    assert.equal(change.from, 'ready')
    assert.equal(change.reason, 'human-reject')
    await refused(repo, ['task', 'reject', 'B'])

    expectCode(await cli(repo, ['tick']), 0)
    assert.equal(repo.task('A').status, 'failed')
    assert.equal(repo.task('A').failedInTier, 2)
    const [escalation] = openEscalations(repo, 'task-failed')
    const retried = expectCode(await cli(repo, ['task', 'retry', 'A']), 0)
    const task = repo.task('A')
    assert.equal(task.status, 'ready')
    assert.equal(task.statusReason, 'human-retry')
    assert.deepEqual([task.failedInTier, task.verifyRounds, task.rebaseRetries, task.blockedBumped, task.tier, task.attempts.length], [0, 0, 0, false, 0, 2])
    assert.ok(retried.stdout.includes(`${escalation.id} (task-failed) is still open`), 'the open question is not closed behind the human\'s back')
    assert.equal(openEscalations(repo, 'task-failed').length, 1)
    assert.ok(actions(repo).includes('task.retry') && actions(repo).includes('task.reject'))
  })

  test('task approve runs the contract gate again: ready when it admits, rejected with exit 4 when it does not', async () => {
    const repo = await setup()
    const ctx = await context(repo)
    const proposed = (id, cmd) => createTask(ctx, { id, title: `task ${id}`, goal: 'g', check: { cmd } }, { origin: 'planner' }).task
    proposed('P1', 'test -f src/P1.txt')
    proposed('P2', 'test -f src/P2.txt')
    proposed('P3', 'true')
    await addTask(repo, 'READY')
    assert.equal(repo.task('P1').status, 'proposed')

    await refused(repo, ['task', 'approve'])
    await refused(repo, ['task', 'approve', 'P1', '--all'])
    await refused(repo, ['task', 'approve', 'NOPE'])
    await refused(repo, ['task', 'approve', 'P1', 'READY'])
    assert.equal(repo.task('P1').status, 'proposed', 'nothing is approved when one id is refused')

    // A planner task without contract files does not pass the gate: stored as rejected, exit 4.
    const one = await json(repo, ['task', 'approve', 'P1'])
    assert.equal(one.code, 4)
    assert.equal(one.value.tasks[0].result, 'contract-missing')
    assert.equal(repo.task('P1').status, 'rejected')

    const human = (id, cmd) => createTask(ctx, { id, title: `task ${id}`, goal: 'g', check: { cmd } }).task
    human('H1', 'test -f src/H1.txt')
    human('H2', 'test -f src/H2.txt')
    const all = await json(repo, ['task', 'approve', '--all'])
    assert.equal(all.code, 4, 'P2 and P3 are refused by the gate')
    assert.deepEqual(all.value.tasks.map((task) => [task.taskId, task.status]).sort(), [['H1', 'ready'], ['H2', 'ready'], ['P2', 'rejected'], ['P3', 'rejected']])
    assert.equal(repo.task('P1').status, 'rejected', 'a rejected task is left alone')
    assert.ok((await cli(repo, ['task', 'approve', '--all'])).stdout.includes('no task is proposed'))
  })

  test('task drop-check removes a verifier-added extra check and its held-out files', async () => {
    const repo = await setup()
    await addTask(repo, 'A')
    const ctx = await context(repo)
    updateTask(ctx, 'A', (task) => {
      task.extraChecks = [
        { id: 'V1', acceptance: null, cmd: 'node probe.mjs', timeoutSec: 60, origin: 'verifier' },
        { id: 'H1', acceptance: null, cmd: 'true', timeoutSec: 60, origin: 'human' },
      ]
    })
    ctx.integrity.write(join(ctx.paths.heldoutCheckDir('A', 'V1'), 'probe.mjs'), 'process.exit(1)\n')

    await refused(repo, ['task', 'drop-check', 'A', 'V1-nope'])
    await refused(repo, ['task', 'drop-check', 'NOPE', 'V1'])
    assert.match((await refused(repo, ['task', 'drop-check', 'A', 'H1'])).stderr, /not added by the verifier/)

    const r = expectCode(await json(repo, ['task', 'drop-check', 'A', 'V1']), 0)
    assert.deepEqual(r.value.extraChecks, ['H1'])
    assert.deepEqual(repo.task('A').extraChecks.map((check) => check.id), ['H1'])
    assert.equal(existsSync(repo.state('heldout', 'A', 'V1')), false)
    assert.equal((await context(repo)).integrity.verify().ok, true, 'the held-out files leave the manifest with them')
    assert.ok(events(repo, 'human.action').some((event) => event.action === 'task.drop-check' && event.taskId === 'A' && event.checkId === 'V1'))
  })
})

// ---------------------------------------------------------------------------------------------
// Sentinels, the lock, integrity
// ---------------------------------------------------------------------------------------------

suite('cli: pause, resume, halt, unhalt (sections 6.1 and 11)', () => {
  test('they create and remove the sentinels, journal what explains them, and a tick exits 2 meanwhile', async () => {
    const repo = await setup()
    await addTask(repo, 'A')

    expectCode(await cli(repo, ['pause']), 0)
    assert.ok(existsSync(repo.state('PAUSE')))
    assert.equal((await json(repo, ['status'])).value.paused, true)
    assert.equal((await json(repo, ['pause'])).value.changed, false, 'pausing twice is not an error')
    assert.deepEqual((await json(repo, ['tick'])).value, { exit: 2, tick: 1, result: 'skipped', reason: 'pause' })
    expectCode(await cli(repo, ['resume']), 0)
    assert.equal(existsSync(repo.state('PAUSE')), false)
    assert.equal((await json(repo, ['status'])).value.paused, false)

    expectCode(await cli(repo, ['halt', 'maintenance', 'window']), 0)
    assert.deepEqual(JSON.parse(readFileSync(repo.state('HALT'), 'utf8')).reason, 'maintenance window')
    const halted = (await json(repo, ['status'])).value.halted
    assert.equal(halted.reason, 'maintenance window')
    assert.ok(!Number.isNaN(Date.parse(halted.at)))
    assert.equal(repo.readState('state.json').halted.reason, 'maintenance window')
    assert.ok((await cli(repo, ['status'])).stdout.includes('HALTED: maintenance window'))
    assert.equal((await json(repo, ['halt', 'again'])).value.changed, false)
    assert.equal((await cli(repo, ['tick'])).code, 2)
    expectCode(await cli(repo, ['unhalt']), 0)
    assert.equal(existsSync(repo.state('HALT')), false)
    assert.equal((await json(repo, ['status'])).value.halted, null)
    assert.equal(repo.readState('state.json').halted, null)

    assert.deepEqual(events(repo, 'human.action').map((event) => event.action).filter((action) => ['pause', 'resume'].includes(action)), ['pause', 'resume'])
    assert.deepEqual(events(repo, 'halt').map((event) => event.reason), ['maintenance window'])
    assert.deepEqual(events(repo, 'unhalt').map((event) => event.action), ['unhalt'])
    assert.deepEqual(events(repo, 'tick.skipped').map((event) => event.reason), ['pause', 'halt'])
    assert.deepEqual(events(repo, 'sentinel.unexplained'), [], 'a sentinel made by the CLI is explained and notifies nobody')

    expectCode(await cli(repo, ['tick']), 0)
    assert.equal(repo.task('A').status, 'accepted')
    assert.equal((await context(repo)).integrity.verify().ok, true)
  })

  test('halt works without a reason; a sentinel made by hand is adopted by the command', async () => {
    const repo = await setup()
    expectCode(await cli(repo, ['halt']), 0)
    assert.equal(JSON.parse(readFileSync(repo.state('HALT'), 'utf8')).reason, 'halted by the human')
    expectCode(await cli(repo, ['unhalt']), 0)

    writeFileSync(repo.state('HALT'), 'by hand')
    assert.equal((await json(repo, ['status'])).value.halted.reason, 'HALT was created outside ratchet')
    expectCode(await cli(repo, ['halt', 'now it is mine']), 0)
    assert.equal(events(repo, 'halt').at(-1).reason, 'now it is mine')
    expectCode(await cli(repo, ['tick']), 2)
    assert.deepEqual(events(repo, 'sentinel.unexplained'), [])
    assert.equal((await json(repo, ['unhalt'])).value.changed, true)
    assert.equal((await json(repo, ['unhalt'])).value.changed, false)
    assert.equal((await json(repo, ['resume'])).value.changed, false)
  })

  test('resume clears no-progress and the role retry caps; unhalt resets consecutiveCrashes', async () => {
    const repo = await setup()
    const ctx = await context(repo)
    updateState(ctx, (state) => {
      state.failedAttemptsSinceProgress = 9
      state.roleFailures = { audit: 2, plan: 3 }
      state.consecutiveCrashes = 3
      state.halted = { reason: 'crash-loop', at: ctx.clock.iso() }
    })
    expectCode(await cli(repo, ['resume']), 0)
    let state = repo.readState('state.json')
    assert.equal(state.failedAttemptsSinceProgress, 0)
    assert.deepEqual(state.roleFailures, { audit: 0, plan: 0 })
    assert.equal(state.consecutiveCrashes, 3, 'resume does not touch the crash counter')

    expectCode(await cli(repo, ['unhalt']), 0)
    state = repo.readState('state.json')
    assert.equal(state.consecutiveCrashes, 0)
    assert.equal(state.halted, null)
  })

  test('they take no lock: they return at once while another supervisor holds it', async () => {
    const repo = await setup()
    const holder = await context(repo)
    assert.equal((await acquireLock(holder, { mode: 'tick' })).acquired, true)
    try {
      const started = Date.now()
      for (const args of [['pause'], ['resume'], ['halt', 'stop'], ['unhalt']]) expectCode(await cli(repo, args), 0, args.join(' '))
      assert.ok(Date.now() - started < 5000, 'no command waited for the lock')
      assert.equal(holder.lock.isHeld(), true, 'the holder still has the lock')
      // Read-only commands do not need it either.
      for (const args of [['status'], ['task', 'list'], ['metrics'], ['digest'], ['escalations'], ['review', 'list']]) expectCode(await cli(repo, args), 0, args.join(' '))
    } finally {
      holder.lock.release()
    }
    assert.equal((await context(repo)).integrity.verify().ok, true, 'concurrent writers of the manifest lost nothing')
  })
})

suite('cli: the lock and the integrity manifest (sections 9.1, 9.6 and 11)', () => {
  test('a state-changing command that cannot get the lock within --wait exits 3 naming the holder, and changes nothing', async () => {
    const repo = await setup()
    await addTask(repo, 'A')
    const holder = await context(repo)
    assert.equal((await acquireLock(holder, { mode: 'tick' })).acquired, true)
    try {
      // The holder's heartbeat rewrites the lock file; everything else must stay as it is.
      const still = () => Object.fromEntries(Object.entries(snapshot(repo)).filter(([name]) => name !== 'lock'))
      const before = still()
      const commands = [
        ['task', 'add', '--id', 'late', '--title', 'late', '--goal', 'g', '--check', 'test -f src/late.txt'],
        ['task', 'reject', 'A'],
        ['goal', 'approve'],
        ['trust'],
        ['gc'],
        ['doctor'],
        ['init'],
        ['dsh', 'setup'],
      ]
      for (const args of commands) {
        const started = Date.now()
        const r = await cli(repo, [...args, '--wait', '0.2'])
        assert.equal(r.code, 3, `${args.join(' ')} exited ${r.code}\n${r.stderr}`)
        assert.ok(r.stderr.includes(`pid ${process.pid}`), `the refusal of ${args.join(' ')} names the holder`)
        assert.ok(Date.now() - started < 5000, 'the command gave up after --wait')
      }
      const busy = await json(repo, ['trust', '--wait', '0'])
      assert.equal(busy.value.error.code, 'E_LOCK_BUSY')
      assert.deepEqual(still(), before)
      assert.deepEqual(repo.tasks().map((task) => task.id), ['A'])
    } finally {
      holder.lock.release()
    }
    expectCode(await cli(repo, ['task', 'reject', 'A']), 0)
  })

  test('without --wait a command waits for a running tick, says so once on stderr, and runs when the lock is released', async () => {
    const repo = await setup()
    await addTask(repo, 'A')
    const holder = await context(repo)
    assert.equal((await acquireLock(holder, { mode: 'tick' })).acquired, true)
    const release = setTimeout(() => holder.lock.release(), 1500)
    try {
      const started = Date.now()
      const r = await cli(repo, ['task', 'reject', 'A'])
      expectCode(r, 0)
      assert.ok(Date.now() - started >= 1000, 'it waited for the holder instead of failing')
      assert.equal(r.stderr.match(/waiting for the supervisor lock held by process \d+/g)?.length, 1, r.stderr)
      assert.match(r.stderr, /--wait 0/)
      assert.equal(repo.task('A').status, 'superseded')
    } finally {
      clearTimeout(release)
      if (holder.lock !== null) holder.lock.release()
    }
  })

  test('a file changed outside ratchet halts the supervisor at the next state-changing command; trust and unhalt recover', async () => {
    const repo = await setup()
    // Section 9.6: an operator file halts only with limits.onOperatorEdit "halt"; by default it is set aside.
    expectCode(await cli(repo, ['config', 'set', 'limits.onOperatorEdit', 'halt']), 0)
    const file = repo.state('config.json')
    const config = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, `${JSON.stringify(merge(config, { tick: { maxAttempts: 3 } }), null, 2)}\n`)

    // Read-only commands still work and do not halt anything.
    expectCode(await cli(repo, ['status']), 0)
    assert.equal(existsSync(repo.state('HALT')), false)

    const add = ['task', 'add', '--id', 'A', '--title', 'task A', '--goal', 'g', '--check', 'test -f src/A.txt']
    const first = await cli(repo, add)
    assert.equal(first.code, 2, first.stderr)
    assert.match(first.stderr, /changed outside ratchet: config\.json.*ratchet trust/)
    assert.deepEqual(repo.tasks(), [], 'the command did nothing')
    assert.ok(existsSync(repo.state('HALT')))
    assert.match(JSON.parse(readFileSync(repo.state('HALT'), 'utf8')).reason, /^integrity: config\.json$/)
    const violations = events(repo, 'integrity.violation')
    assert.equal(violations.length, 1)
    assert.deepEqual(violations[0].paths, ['config.json'])
    assert.equal(violations[0].step, 'cli:task add')
    assert.deepEqual(events(repo, 'halt').map((event) => event.reason), ['integrity: config.json'])
    assert.equal(openEscalations(repo, 'integrity').length, 1)
    assert.equal(repo.readState('state.json').halted.reason, 'integrity: config.json')
    assert.equal(existsSync(repo.state('lock')), false)

    // Asked again, the same violation is reported, not recorded twice.
    const second = await json(repo, ['review', 'ack', '--all'])
    assert.equal(second.code, 2)
    assert.equal(second.value.error.code, 'E_HALTED_INTEGRITY')
    assert.equal(events(repo, 'integrity.violation').length, 1)
    assert.equal(openEscalations(repo, 'integrity').length, 1)
    assert.equal((await cli(repo, ['tick'])).code, 2)

    const trusted = expectCode(await json(repo, ['trust']), 0, 'trust')
    assert.deepEqual(trusted.value.accepted, [{ path: 'config.json', reason: 'modified' }])
    assert.ok(actions(repo).includes('trust'))
    expectCode(await cli(repo, ['unhalt']), 0)
    expectCode(await cli(repo, add), 0)
    assert.equal(repo.task('A').status, 'ready')
    assert.equal(events(repo, 'integrity.violation').length, 1)
  })

  test('unhalt and resume refuse while state.json itself is not what ratchet wrote', async () => {
    const repo = await setup()
    expectCode(await cli(repo, ['halt', 'stop']), 0)
    expectCode(await cli(repo, ['pause']), 0)
    appendFileSync(repo.state('state.json'), '\n')
    for (const command of ['unhalt', 'resume']) {
      const r = await refused(repo, [command])
      assert.match(r.stderr, /state\.json is not what ratchet wrote.*ratchet trust/)
    }
    assert.ok(existsSync(repo.state('HALT')) && existsSync(repo.state('PAUSE')))
    // Halting and pausing must always work.
    expectCode(await cli(repo, ['halt', 'still works']), 0)
    expectCode(await cli(repo, ['trust']), 0)
    expectCode(await cli(repo, ['unhalt']), 0)
    expectCode(await cli(repo, ['resume']), 0)
    assert.equal(existsSync(repo.state('HALT')) || existsSync(repo.state('PAUSE')), false)
  })

  test('an invalid config.json makes every command exit 3, tick included; doctor reports it as a failed check', async () => {
    const repo = await setup()
    const file = repo.state('config.json')
    const good = readFileSync(file, 'utf8')
    writeFileSync(file, `${JSON.stringify({ ...JSON.parse(good), bogusKey: true }, null, 2)}\n`)
    for (const args of [['status'], ['tick'], ['task', 'list'], ['metrics'], ['trust'], ['task', 'add', '--id', 'N', '--title', 't', '--goal', 'g', '--check', 'c'], ['pause'], ['timer', 'print']]) {
      const r = await refused(repo, args)
      assert.match(r.stderr, /bogusKey/)
    }
    const doctor = await json(repo, ['doctor'])
    assert.equal(doctor.code, 4)
    assert.equal(doctor.value.ok, false)
    assert.deepEqual(doctor.value.checks.map((check) => [check.id, check.status]), [['git', 'pass'], ['config', 'fail']])
    assert.match(doctor.value.checks[1].detail, /bogusKey/)

    writeFileSync(file, `${JSON.stringify(merge(JSON.parse(good), { roles: { verifier: null }, verification: { mode: 'required' } }), null, 2)}\n`)
    const r = await cli(repo, ['status'])
    assert.equal(r.code, 3)
    assert.ok(r.stderr.includes('roles.verifier') && r.stderr.includes('verification.mode'))
    writeFileSync(file, '{ "version": 1,')
    assert.equal((await cli(repo, ['status'])).code, 3)
    writeFileSync(file, good)
    expectCode(await cli(repo, ['status']), 0)
  })
})

// ---------------------------------------------------------------------------------------------
// doctor, gc, timer, dsh setup
// ---------------------------------------------------------------------------------------------

suite('cli: doctor, gc, timer, dsh setup (sections 11 and 12.2)', () => {
  test('doctor exits 0 on a configured project and 4 when a check fails; warnings do not fail', async () => {
    const repo = await setup({ config: { project: { regression: { cmd: 'sh test/add.check.sh', timeoutSec: 60 } } } })
    const before = snapshot(repo)
    const ok = expectCode(await cli(repo, ['doctor']), 0, 'doctor')
    assert.match(ok.stdout, /^ok {3}git: /)
    assert.ok(ok.stdout.includes('warn verification:') && ok.stdout.includes('doctor: no check failed, 3 warning(s)'))
    assert.deepEqual(snapshot(repo), before, 'doctor changes nothing')
    const report = (await json(repo, ['doctor'])).value
    assert.equal(report.ok, true)
    assert.equal(report.checks.find((check) => check.id === 'regression-run').status, 'pass')

    await configure(repo, { project: { protected: [] } })
    const failing = await cli(repo, ['doctor'])
    assert.equal(failing.code, 4)
    assert.match(failing.stdout, /FAIL protected: project\.protected is empty/)
    assert.ok(failing.stdout.includes('doctor: 1 check(s) failed'))

    await configure(repo, { project: { protected: ['test/**'], regression: { cmd: 'exit 1' } } })
    assert.equal((await cli(repo, ['doctor'])).code, 4)
    await configure(repo, { project: { regression: { cmd: '' } } })
    const empty = await cli(repo, ['doctor'])
    assert.equal(empty.code, 4)
    assert.match(empty.stdout, /FAIL regression: project\.regression\.cmd is empty/)
  })

  test('gc runs the housekeeping sweep under the lock', async () => {
    const repo = await setup()
    await addTask(repo, 'A')
    expectCode(await cli(repo, ['tick']), 0)
    const stray = join(repo.work, 'scratch', 'left-behind')
    mkdirSync(stray, { recursive: true })
    writeFileSync(join(stray, 'file'), 'x')
    const receipt = repo.state(repo.task('A').accepted.receipt)

    const r = expectCode(await json(repo, ['gc']), 0, 'gc')
    assert.deepEqual(r.value.removedDirs, [stray])
    assert.equal(existsSync(stray), false)
    assert.ok(existsSync(receipt), 'the receipt of an accepted task is never deleted')
    assert.ok(actions(repo).includes('gc'))
    assert.equal(existsSync(repo.state('lock')), false)

    // Reachable from the main branch: the sweep marks the task merged.
    repo.git('merge', '-q', '--ff-only', 'ratchet/integration')
    assert.deepEqual((await json(repo, ['gc'])).value.merged, ['A'])
    assert.equal(repo.task('A').status, 'merged')
  })

  test('timer print outputs the unit with the node path, the caller\'s PATH and tick, and installs nothing', async () => {
    const repo = await setup()
    const home = tmp('ratchet-home-')
    const path = `${tmp('ratchet-shims-')}:/usr/bin:/bin`
    const before = snapshot(repo)
    const r = expectCode(await cli(repo, ['timer', 'print', '--interval', '120'], { env: { HOME: home, XDG_CONFIG_HOME: join(home, '.config'), PATH: path } }), 0, 'timer print')
    assert.ok(r.stdout.includes(process.execPath))
    assert.ok(r.stdout.includes(path.split(':')[0]))
    assert.ok(r.stdout.includes('tick'))
    assert.ok(r.stdout.includes(repo.dir))
    assert.ok(r.stdout.includes('120'))
    assert.deepEqual(readdirSync(home, { recursive: true }), [], 'print writes no unit file')
    assert.deepEqual(snapshot(repo), before)
    assert.equal((await json(repo, ['timer', 'print'], { env: { HOME: home, PATH: path } })).value.intervalSec, 60)
    for (const interval of ['0', 'soon']) assert.equal((await cli(repo, ['timer', 'print', '--interval', interval])).code, 3)
    assert.equal((await cli(repo, ['timer', 'explode'])).code, 3)
  })

  test('dsh setup writes the overlay, adds the runner "local" and keeps the manifest whole', async () => {
    const repo = await setup()
    const home = tmp('ratchet-dsh-home-')
    mkdirSync(join(home, 'profiles', 'desktop'), { recursive: true })
    const llm = ['- id: llm-pi-ai', '  config:', '    providers:', '      test-route:', '        api: openai-completions', '        baseURL: http://127.0.0.1:18080/v1'].join('\n')
    writeFileSync(join(home, 'profiles', 'desktop', 'cordis.patch.yml'), `- id: theme-settings\n  config: { mode: dark }\n${llm}\n- id: agent-default-model\n  config:\n    provider: test-route\n    model: test-model\n`)

    await refused(repo, ['dsh', 'setup', '--from-profile', 'nope'], { env: { DSH_HOME: home } })
    await refused(repo, ['dsh', 'setup', '--provider', 'only'], { env: { DSH_HOME: home } })
    const r = expectCode(await json(repo, ['dsh', 'setup'], { env: { DSH_HOME: home } }), 0, 'dsh setup')
    assert.equal(r.value.overlay, repo.state('dsh', 'worker.patch.yml'))
    const overlay = readFileSync(repo.state('dsh', 'worker.patch.yml'), 'utf8')
    assert.ok(overlay.includes(llm) && overlay.includes('test-model') && !overlay.includes('theme-settings'))
    assert.match(overlay, /name: "\/[^"]*ratchet-gate\/index\.js"/)
    assert.ok(overlay.includes('inject: [headlessStartup, ratchetGate]'))
    const config = repo.readState('config.json')
    assert.equal(config.runners.local.preset, 'dsh')
    assert.deepEqual(config.runners.local.patches, [repo.state('dsh', 'worker.patch.yml')])
    assert.ok(config.runners.w, 'existing runners are kept')
    assert.ok(events(repo, 'human.action').some((event) => event.action === 'dsh.setup'))
    assert.ok(!r.stdout.includes('baseURL'), 'the copied rows are not printed')

    expectCode(await cli(repo, ['status']), 0)
    expectCode(await cli(repo, ['tick']), 0)
    appendFileSync(repo.state('dsh', 'worker.patch.yml'), '- id: sandbox-policy\n  disabled: true\n')
    assert.equal((await cli(repo, ['tick'])).code, 2, 'an edited overlay is an integrity violation')
    assert.ok(events(repo, 'integrity.violation').some((event) => event.paths.some((path) => path.endsWith('worker.patch.yml'))))
  })
})

// ---------------------------------------------------------------------------------------------
// plan, canary, sync
// ---------------------------------------------------------------------------------------------

suite('cli: plan, canary, sync (sections 7.4, 7.5, 7.7 and 11)', () => {
  test('plan and canary refuse a project without the role (exit 3); all three exit 2 while halted or paused', async () => {
    const repo = await setup()
    assert.match((await refused(repo, ['plan'])).stderr, /planner/)
    assert.match((await refused(repo, ['canary'])).stderr, /verifier/)
    for (const [stop, start] of [['pause', 'resume'], ['halt', 'unhalt']]) {
      expectCode(await cli(repo, [stop]), 0)
      const before = snapshot(repo)
      for (const command of ['plan', 'canary', 'sync']) {
        const r = await json(repo, [command])
        assert.equal(r.code, 2, `${command} while the supervisor is stopped by ${stop}`)
        assert.equal(r.value.error.code, stop === 'pause' ? 'E_PAUSED' : 'E_HALTED')
      }
      assert.deepEqual(snapshot(repo), before)
      expectCode(await cli(repo, [start]), 0)
    }
  })

  test('plan runs the planner now: exit 0 when a task is admitted, 4 when none is', async () => {
    const plan = (tasks) => `bump()\nfor (const t of ${JSON.stringify(tasks)}) for (const f of t.contractFiles) write(f, 'test -f src/' + t.title + '.txt\\n')\nout('plan', { tasks: ${JSON.stringify(tasks)} })`
    const item = (name, over = {}) => ({ title: name, goal: `src/${name}.txt exists`, acceptance: [`src/${name}.txt exists`], check: { cmd: `sh test/${name}.check.sh`, timeoutSec: 30 }, contractFiles: [`test/${name}.check.sh`], protected: [], scope: [], deps: [], ...over })
    const repo = await setup({ agents: { w: IDLE, p: plan([item('alpha'), item('noop', { check: { cmd: 'true', timeoutSec: 30 } })]) }, config: { roles: { planner: 'p' } } })
    const r = expectCode(await json(repo, ['plan']), 0, 'plan')
    assert.equal(r.value.result, 'admitted')
    assert.equal(r.value.admitted, 1)
    assert.equal(r.value.rejected, 1)
    assert.deepEqual(repo.tasks().map((task) => [task.title, task.status]).sort(), [['alpha', 'ready'], ['noop', 'rejected']])
    assert.ok(events(repo, 'human.action').some((event) => event.action === 'plan'))
    assert.equal(counter(repo, 'p'), 1)

    const none = await setup({ agents: { w: IDLE, p: plan([item('noop', { check: { cmd: 'true', timeoutSec: 30 } })]) }, config: { roles: { planner: 'p' } } })
    const refusedAll = await json(none, ['plan'])
    assert.equal(refusedAll.code, 4)
    // FLOW.md F16.1: every task refused by the contract gate.
    assert.equal(refusedAll.value.result, 'refused')
  })

  test('sync: up to date, advanced, and a conflict that opens one sync escalation and exits 4', async () => {
    const repo = await setup({ files: { ...FILES, 'src/value.txt': 'original\n' }, agents: { w: "bump()\nwrite('src/value.txt', 'changed by the worker')\nwrite('src/' + TASK_ID + '.txt', 'done')" } })
    const upToDate = expectCode(await json(repo, ['sync']), 0, 'sync')
    assert.equal(upToDate.value.result, 'up-to-date')

    repo.write('docs/notes.md', 'human work\n')
    const human = repo.commit('human work on main')
    const advanced = expectCode(await json(repo, ['sync']), 0, 'sync')
    assert.equal(advanced.value.result, 'advanced')
    assert.equal(repo.rev('ratchet/integration'), human)
    assert.equal(repo.readState('state.json').integration, human)

    await addTask(repo, 'A')
    expectCode(await cli(repo, ['tick']), 0)
    assert.equal(repo.task('A').status, 'accepted')
    const tip = repo.rev('ratchet/integration')
    repo.write('src/value.txt', 'changed by the human\n')
    repo.commit('the human edits the same line')

    const conflict = await json(repo, ['sync'])
    assert.equal(conflict.code, 4)
    assert.equal(conflict.value.result, 'conflict')
    assert.equal(repo.rev('ratchet/integration'), tip, 'integration is unchanged')
    const [escalation] = openEscalations(repo, 'sync')
    assert.equal(conflict.value.escalation, escalation.id)
    assert.ok(JSON.stringify(escalation).includes('src/value.txt'))
    assert.equal((await json(repo, ['sync'])).code, 4)
    assert.equal(openEscalations(repo, 'sync').length, 1, 'the same failed sync does not open a second question')
    assert.equal(repo.git('status', '--porcelain'), '', 'the working tree is untouched')
  })

  test('an escalation opened by hand shows in status and in the digest', async () => {
    const repo = await setup()
    const ctx = await context(repo)
    const opened = await openEscalation(ctx, { kind: 'audit', question: 'ZZ-AUDIT-QUESTION is the goal still right?', recommendation: 'answer it' })
    assert.deepEqual((await json(repo, ['status'])).value.escalations, [opened.id])
    assert.ok((await cli(repo, ['digest'])).stdout.includes('ZZ-AUDIT-QUESTION'))
    assert.equal(loadState(ctx).tick, 0)
  })
})

// ---------------------------------------------------------------------------------------------
// Signals
// ---------------------------------------------------------------------------------------------

suite('cli: signals (section 11, exit 5)', () => {
  const alive = (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  test('a command that holds the lock and is interrupted kills what it started, releases the lock and exits 5', async () => {
    const repo = await setup()
    const marker = join(repo.aux, 'check-started')
    const { child, done } = ratchetAsync(repo, ['task', 'add', '--id', 'SLOW', '--title', 'slow check', '--goal', 'g', '--check', `echo $$ > '${marker}'; sleep 60`])
    await waitFor(() => existsSync(marker) && readFileSync(marker, 'utf8').trim() !== '')
    const checkPid = Number(readFileSync(marker, 'utf8').trim())
    assert.ok(alive(checkPid))
    assert.ok(existsSync(repo.state('lock')), 'the command holds the lock while its check runs')

    child.kill('SIGTERM')
    const r = await done
    assert.equal(r.code, 5, r.stderr)
    await waitFor(() => !alive(checkPid))
    assert.equal(existsSync(repo.state('lock')), false, 'the lock is released')
    assert.equal(repo.task('SLOW').status, 'proposed', 'an interrupted admission decides nothing')
    assert.deepEqual(readdirSync(join(repo.work, 'scratch')), [], 'the scratch repository is removed')
    assert.equal((await context(repo)).integrity.verify().ok, true)
  })

  test('run ends between two ticks with exit 5 when it is interrupted', async () => {
    const repo = await setup()
    const { child, done } = ratchetAsync(repo, ['run', '--interval', '120'])
    await waitFor(() => existsSync(repo.state('state.json')) && repo.readState('state.json').tick >= 1 && !existsSync(repo.state('lock')))
    const started = Date.now()
    child.kill('SIGINT')
    const r = await done
    assert.equal(r.code, 5, r.stderr)
    assert.ok(Date.now() - started < 10_000, 'the sleep between ticks was cut short')
    assert.equal(repo.readState('state.json').tick, 1)
    assert.match(r.stdout, /tick 1: idle/)
  })
})

describe('cli', { concurrency: 3 }, () => {
  for (const [name, body] of suites) describe(name, { concurrency: 4 }, body)
})
