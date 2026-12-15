import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { initConfig } from '../../src/config.mjs'
import { createContext } from '../../src/context.mjs'
import { CHECK_STATUSES, doctorText, resolveProgram, runDoctor } from '../../src/doctor.mjs'
import { listDir, sha256File } from '../../src/fsx.mjs'
import { FILES, cleanup, makeProject } from '../helpers/unit-project.mjs'

after(() => cleanup())

const NODE = process.execPath

function deep(base, extra) {
  if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) return extra
  const out = base !== null && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {}
  for (const [key, value] of Object.entries(extra)) out[key] = deep(out[key], value)
  return out
}

/** A project that passes every check: an approved goal, a worker runner, protected paths, a passing regression command. */
async function project({ config = {}, goal = true, files = FILES } = {}) {
  const base = {
    roles: { worker: ['w'] },
    runners: { w: { preset: 'command', format: 'text', argv: [NODE, '-e', ''] } },
    project: { regression: { cmd: 'test -f src/value.txt', timeoutSec: 30 } },
  }
  const made = await makeProject({ files, config: deep(base, config) })
  const { ctx } = made
  if (goal) {
    writeFileSync(ctx.paths.goal(), '# Goal\n\nKeep the value file working.\n')
    ctx.integrity.writeJson(ctx.paths.goalLock(), { sha256: sha256File(ctx.paths.goal()), approvedAt: ctx.clock.iso() })
  }
  return made
}

const find = (report, id) => report.checks.find((check) => check.id === id)
const status = (report, id) => find(report, id)?.status ?? null
const failed = (report) => report.checks.filter((check) => check.status === 'fail').map((check) => check.id)

/** SHA-256 of every file in a directory tree, by relative path. */
function snapshot(dir, rel = '', out = {}) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const name = rel === '' ? entry.name : `${rel}/${entry.name}`
    if (entry.isDirectory()) snapshot(join(dir, entry.name), name, out)
    else if (entry.isFile()) out[name] = createHash('sha256').update(readFileSync(join(dir, entry.name))).digest('hex')
  }
  return out
}

describe('doctor: resolving a runner binary (section 11)', { concurrency: 4 }, () => {
  test('an absolute path must be an executable file; a bare name is looked up in PATH', () => {
    assert.equal(resolveProgram(NODE), NODE)
    assert.equal(resolveProgram('/no/such/binary'), null)
    assert.equal(resolveProgram('sh', { path: '/nonexistent:/bin:/usr/bin' }), '/bin/sh')
    assert.equal(resolveProgram('sh', { path: '' }), null)
    assert.equal(resolveProgram('definitely-not-a-program-zz', { path: '/bin:/usr/bin' }), null)
    assert.equal(resolveProgram('', { path: '/bin' }), null)
  })

  test('a relative path with a slash never resolves (a runner starts in a scratch directory), nor does a file without the execute bit', async () => {
    const { root } = await makeProject()
    const plain = join(root, 'plain.sh')
    writeFileSync(plain, '#!/bin/sh\n')
    chmodSync(plain, 0o644)
    assert.equal(resolveProgram(plain), null)
    chmodSync(plain, 0o755)
    assert.equal(resolveProgram(plain), plain)
    assert.equal(resolveProgram('./plain.sh', { path: root }), null)
    assert.equal(resolveProgram(root), null, 'a directory is not a program')
    assert.equal(resolveProgram('plain.sh', { path: `relative/dir:${root}` }), plain, 'relative PATH entries are skipped')
  })
})

describe('doctor: a configured project (sections 4 and 11)', { concurrency: 4 }, () => {
  test('passes: nothing fails, the four standing warnings are warnings, and nothing is left behind', async () => {
    const { ctx } = await project()
    const before = snapshot(ctx.stateDir)
    const report = await runDoctor(ctx)
    assert.equal(report.ok, true, doctorText(report))
    assert.equal(report.failed, 0)
    assert.equal(report.aborted, false)
    assert.deepEqual(failed(report), [])
    for (const check of report.checks) assert.ok(CHECK_STATUSES.includes(check.status) && typeof check.detail === 'string' && check.detail !== '', check.id)
    for (const id of ['git', 'config', 'work-root', 'integrity', 'state', 'sentinels', 'goal', 'branches', 'integration-checkout', 'roles', 'runner w', 'protected', 'budget', 'decisions', 'regression-run']) {
      assert.equal(status(report, id), 'pass', `${id}: ${find(report, id)?.detail}`)
    }
    assert.equal(status(report, 'confinement w'), 'warn', 'a command runner is not confined to its working directory')
    assert.equal(status(report, 'regression'), 'warn', 'format "exit" cannot detect deleted tests')
    assert.equal(status(report, 'verification'), 'warn', 'verification.mode is "off"')
    assert.equal(status(report, 'monitor w'), 'warn', 'text output carries no tool-call events')
    assert.equal(report.warnings, 4)
    assert.equal(status(report, 'setup'), 'skip', 'an empty setup command is not configured, which is not a failure')
    assert.equal(status(report, 'dsh'), 'skip')
    assert.deepEqual(snapshot(ctx.stateDir), before, 'doctor changes nothing in the state directory')
    assert.deepEqual([...listDir(ctx.paths.scratchRoot()), ...listDir(ctx.paths.ioRoot())], [], 'its scratch repository and output directory are removed')
  })

  test('fails when project.protected is empty', async () => {
    const { ctx } = await project({ config: { project: { protected: [] } } })
    const report = await runDoctor(ctx, { commands: false })
    assert.equal(report.ok, false)
    assert.deepEqual(failed(report), ['protected'])
    assert.match(find(report, 'protected').detail, /project\.protected is empty/)
  })

  test('fails when project.regression.cmd is empty, and runs nothing for it', async () => {
    const { ctx } = await project({ config: { project: { regression: { cmd: '' } } } })
    const report = await runDoctor(ctx)
    assert.deepEqual(failed(report), ['regression'])
    assert.match(find(report, 'regression').detail, /regression/)
    assert.equal(status(report, 'regression-run'), 'skip')
    assert.equal(status(report, 'setup'), 'skip')
  })

  test('fails when the regression command does not pass on mainBranch, showing the end of its output', async () => {
    const { ctx } = await project({ config: { project: { regression: { cmd: 'echo ZZ-SUITE-BROKEN; exit 1' } } } })
    const report = await runDoctor(ctx)
    assert.deepEqual(failed(report), ['regression-run'])
    assert.match(find(report, 'regression-run').detail, /is fail on main/)
    assert.ok(find(report, 'regression-run').detail.includes('ZZ-SUITE-BROKEN'))
  })

  test('a regression command that cannot run is undetermined, which is a failure and never a pass', async () => {
    const { ctx } = await project({ config: { project: { regression: { cmd: 'exit 127' } } } })
    const report = await runDoctor(ctx)
    assert.deepEqual(failed(report), ['regression-run'])
    assert.match(find(report, 'regression-run').detail, /undetermined/)
  })

  test('runs the commands on mainBranch, not on the working tree or the integration branch', async () => {
    const made = await project({ config: { project: { regression: { cmd: 'test -f only-on-main.txt' } } } })
    assert.deepEqual(failed(await runDoctor(made.ctx)), ['regression-run'])
    made.write('only-on-main.txt', 'x\n')
    assert.deepEqual(failed(await runDoctor(made.ctx)), ['regression-run'], 'an uncommitted file is not on mainBranch')
    made.commit('add the file on main')
    assert.equal(status(await runDoctor(made.ctx), 'regression-run'), 'pass')
  })

  test('fails when project.setup does not pass, and then does not run the regression command', async () => {
    const { ctx, root } = await project({ config: { project: { setup: { cmd: 'echo ZZ-SETUP-BROKEN; exit 3', timeoutSec: 30 } } } })
    const report = await runDoctor(ctx)
    assert.deepEqual(failed(report), ['setup'])
    assert.ok(find(report, 'setup').detail.includes('ZZ-SETUP-BROKEN'))
    assert.equal(status(report, 'regression-run'), 'skip')

    const good = await project({ config: { project: { setup: { cmd: `echo ran > "${join(root, 'setup-ran')}"`, timeoutSec: 30 } } } })
    const passing = await runDoctor(good.ctx)
    assert.equal(status(passing, 'setup'), 'pass')
    assert.equal(status(passing, 'regression-run'), 'pass')
    assert.equal(readFileSync(join(root, 'setup-ran'), 'utf8'), 'ran\n')
  })

  test('format "count": no warning, the count is reported, and a suite without a count is a failure', async () => {
    const counted = await project({ config: { project: { regression: { cmd: 'echo "passed 7"', format: 'count', passCountRegex: 'passed (\\d+)' } } } })
    const report = await runDoctor(counted.ctx)
    assert.equal(status(report, 'regression'), 'pass')
    assert.equal(status(report, 'regression-run'), 'pass')
    assert.match(find(report, 'regression-run').detail, /7 passing/)

    const uncounted = await project({ config: { project: { regression: { cmd: 'echo nothing', format: 'count', passCountRegex: 'passed (\\d+)' } } } })
    assert.deepEqual(failed(await runDoctor(uncounted.ctx)), ['regression-run'])
  })

  test('commands: false leaves out the two checks that run commands', async () => {
    const { ctx } = await project({ config: { project: { regression: { cmd: 'exit 1' } } } })
    const report = await runDoctor(ctx, { commands: false })
    assert.equal(find(report, 'setup'), undefined)
    assert.equal(find(report, 'regression-run'), undefined)
    assert.equal(report.ok, true)
  })

  test('a signal that cuts a command short marks the report as aborted', async () => {
    const { ctx } = await project({ config: { project: { regression: { cmd: 'sleep 20' } } } })
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 300)
    const started = Date.now()
    const report = await runDoctor(ctx, { signal: controller.signal })
    assert.ok(Date.now() - started < 10_000, 'the command was cut short')
    assert.equal(report.aborted, true)
    assert.notEqual(status(report, 'regression-run'), 'pass')
    assert.deepEqual([...listDir(ctx.paths.scratchRoot()), ...listDir(ctx.paths.ioRoot())], [])
  })
})

describe('doctor: roles and runners (sections 3, 9.5 and 11)', { concurrency: 4 }, () => {
  test('fails when roles.worker is empty', async () => {
    const { ctx } = await project({ config: { roles: { worker: [] } } })
    const report = await runDoctor(ctx, { commands: false })
    assert.deepEqual(failed(report), ['roles'])
  })

  test('fails for a runner a role uses whose binary does not resolve; only warns for an unused one', async () => {
    const { ctx } = await project({
      config: {
        runners: {
          w: { preset: 'command', format: 'text', argv: ['/no/such/agent', '--x'] },
          spare: { preset: 'command', format: 'text', argv: ['not-on-any-path-zz'] },
          shell: { preset: 'command', format: 'text', argv: ['sh', '-c', 'true'] },
          templ: { preset: 'command', format: 'text', argv: ['{cwd}/agent.sh'] },
          rel: { preset: 'command', format: 'text', argv: ['./agent.sh'] },
        },
      },
    })
    const report = await runDoctor(ctx, { commands: false })
    assert.deepEqual(failed(report), ['runner w'])
    assert.match(find(report, 'runner w').detail, /\/no\/such\/agent is not an executable file.*worker/)
    assert.equal(status(report, 'runner spare'), 'warn')
    assert.equal(status(report, 'runner shell'), 'pass')
    assert.match(find(report, 'runner shell').detail, /\/sh/)
    assert.equal(status(report, 'runner templ'), 'skip', 'a program inside the run directory is resolved when the runner starts')
    assert.equal(status(report, 'runner rel'), 'warn')
    assert.match(find(report, 'runner rel').detail, /must be absolute/)
  })

  test('a runner is looked up in the PATH it is started with (config.env and the runner\'s env included)', async () => {
    const made = await project()
    const bin = join(made.root, 'agent bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'my-agent-zz'), '#!/bin/sh\n')
    chmodSync(join(bin, 'my-agent-zz'), 0o755)
    const { ctx } = await project({ config: { runners: { w: { preset: 'command', format: 'text', argv: ['my-agent-zz'], env: { PATH: `${bin}:/usr/bin:/bin` } } } } })
    const report = await runDoctor(ctx, { commands: false })
    assert.equal(status(report, 'runner w'), 'pass', find(report, 'runner w').detail)
    assert.ok(find(report, 'runner w').detail.includes(join(bin, 'my-agent-zz')))
  })

  test('warns for every worker runner, a DSH sandbox included: no preset keeps a worker from reading the state directory', async () => {
    // DSH's workspace-write and read-only sandboxes are `(allow default) (deny file-write*)` plus writable
    // roots (docs/dsh-api/sandbox.md section 1): they fence writes only, so the state directory, held-out
    // checks included, stays readable. Doctor calls a runner confined only when it cannot read the state
    // directory, which no preset achieves; the detail says what each runner can and cannot do.
    const made = await project()
    const overlay = made.ctx.paths.dshOverlay()
    const raw = {
      ...initConfig(),
      worktreeRoot: made.ctx.workRoot,
      project: { protected: ['test/**'], regression: { cmd: 'true', timeoutSec: 30, format: 'exit', passCountRegex: '' } },
      roles: { worker: ['boxed', 'wide', 'gated', 'ro', 'open', 'cmd', 'cc'] },
      runners: {
        boxed: { preset: 'dsh', profile: 'headless', dshBin: NODE },
        wide: { preset: 'dsh', profile: 'headless', dshBin: NODE, addDirs: [made.root] },
        gated: { preset: 'dsh', profile: 'headless', dshBin: NODE, patches: [overlay] },
        ro: { preset: 'dsh', profile: 'headless', dshBin: NODE, permissionMode: 'read-only' },
        open: { preset: 'dsh', profile: 'headless', dshBin: NODE, permissionMode: 'danger-full-access' },
        cmd: { preset: 'command', format: 'text', argv: [NODE] },
        cc: { preset: 'claude', model: 'some-model', claudeBin: NODE },
      },
    }
    const ctx = createContext({ repo: made.repo, stateDir: made.ctx.stateDir, config: raw, env: made.ctx.env, log: () => {} })
    ctx.integrity.write(overlay, '# the generated overlay (its rows do not matter here)\n')
    const report = await runDoctor(ctx, { commands: false })
    for (const name of Object.keys(raw.runners)) {
      const check = find(report, `confinement ${name}`)
      assert.equal(check?.status, 'warn', `${name}: ${check?.detail}`)
      assert.match(check.detail, new RegExp(`^worker runner ${name} can read the state directory, held-out checks and metric files, verifier evidence`), name)
    }
    const detail = (name) => find(report, `confinement ${name}`).detail
    assert.match(detail('boxed'), /the DSH workspace-write sandbox fences writes only \(its shell and file tools cannot write outside its working directory, its I\/O directory, \/tmp and the per-user temp directory\) and leaves every file this user can read readable$/)
    assert.match(detail('wide'), /its I\/O directory, its addDirs, \/tmp/)
    assert.match(detail('gated'), /fences writes only .*; ratchet-gate's stop gate runs the task's checks \(the worker's own code\) outside that sandbox, where they can also write wherever this user can$/)
    assert.doesNotMatch(detail('boxed'), /ratchet-gate/, 'only a runner that loads the generated overlay runs the stop gate')
    assert.match(detail('ro'), /the DSH read-only sandbox fences writes only \(its shell and file tools cannot write any file\)/)
    assert.match(detail('open'), /permissionMode "danger-full-access" is no sandbox, so it can read and write every file this user can$/)
    assert.match(detail('cmd'), /preset "command" runs the agent without a sandbox, so it can read and write every file this user can$/)
    assert.match(detail('cc'), /ratchet starts Claude Code without a sandbox/)
    assert.equal(report.ok, true, 'warnings do not fail')
  })

  test('lists every frontier runner whose format cannot report a cost as unmetered', async () => {
    const { ctx } = await project({
      config: {
        roles: { worker: ['zz-text'] },
        runners: {
          'zz-text': { preset: 'command', format: 'text', argv: [NODE], frontier: true },
          'zz-dsh': { preset: 'command', format: 'dsh-json', argv: [NODE], frontier: true },
          'zz-claude': { preset: 'claude', model: 'm', claudeBin: NODE, frontier: true },
          'zz-free': { preset: 'command', format: 'text', argv: [NODE] },
        },
      },
    })
    const report = await runDoctor(ctx, { commands: false })
    assert.equal(status(report, 'budget'), 'warn')
    const { detail } = find(report, 'budget')
    assert.ok(detail.includes('zz-text') && detail.includes('zz-dsh'), 'frontier runners whose format carries no cost')
    assert.ok(!detail.includes('zz-claude'), 'claude-stream-json reports its cost')
    assert.ok(!detail.includes('zz-free'), 'a runner that is not a frontier runner is not charged at all')
    assert.equal(report.ok, true)
  })

  test('verification: warns while it is off, and while a required canary has not passed', async () => {
    const off = await project()
    assert.match(find(await runDoctor(off.ctx, { commands: false }), 'verification').detail, /"off"/)

    const runners = { w: { preset: 'command', format: 'text', argv: [NODE] }, v: { preset: 'command', format: 'text', argv: [NODE] } }
    const needsCanary = await project({ config: { roles: { verifier: 'v' }, runners, verification: { mode: 'required' } } })
    const waiting = find(await runDoctor(needsCanary.ctx, { commands: false }), 'verification')
    assert.equal(waiting.status, 'warn')
    assert.match(waiting.detail, /canary/)

    const ready = await project({ config: { roles: { verifier: 'v' }, runners, verification: { mode: 'required', canary: { required: false } } } })
    assert.equal(status(await runDoctor(ready.ctx, { commands: false }), 'verification'), 'pass')
  })
})

describe('doctor: the state of the project (sections 2, 7.5, 8.1, 9.6)', { concurrency: 4 }, () => {
  test('fails when the work root is inside the repository', async () => {
    const { ctx } = await project({ config: { worktreeRoot: 'work-inside' } })
    const report = await runDoctor(ctx, { commands: false })
    assert.deepEqual(failed(report), ['work-root'])
    assert.match(find(report, 'work-root').detail, /inside the repository/)
  })

  test('with a misplaced work root it runs no command and creates nothing there (section 2)', async () => {
    // A scratch repository lives under the work root; in the working tree or the state directory it would
    // write where ratchet must never write, so doctor reports the work root and skips both commands.
    for (const [where, inside] of [['work-inside', 'inside the repository'], ['.ratchet/work', 'inside the state directory']]) {
      const made = await project()
      const ranLog = join(made.root, `ran-${where.replace(/\W/g, '')}.log`)
      const commandsThatLog = {
        setup: { cmd: `pwd >> "${ranLog}"`, timeoutSec: 30 },
        regression: { cmd: `pwd >> "${ranLog}"`, timeoutSec: 30, format: 'exit', passCountRegex: '' },
      }
      const raw = { ...initConfig(), worktreeRoot: where, project: { protected: ['test/**'], ...commandsThatLog }, roles: { worker: ['w'] }, runners: { w: { preset: 'command', format: 'text', argv: [NODE, '-e', ''] } } }
      const ctx = createContext({ repo: made.repo, stateDir: made.ctx.stateDir, config: raw, env: made.ctx.env, log: () => {} })
      const before = snapshot(ctx.stateDir)
      const report = await runDoctor(ctx)
      assert.equal(status(report, 'work-root'), 'fail', where)
      assert.match(find(report, 'work-root').detail, new RegExp(inside))
      for (const id of ['setup', 'regression-run']) {
        assert.equal(status(report, id), 'skip', `${where} ${id}: ${find(report, id)?.detail}`)
        assert.match(find(report, id).detail, /work root is misplaced/)
      }
      assert.equal(readFileSync(ranLog, { encoding: 'utf8', flag: 'a+' }), '', `${where}: no configured command ran`)
      assert.equal(existsSync(ctx.workRoot), false, `${where}: doctor created nothing at ${ctx.workRoot}`)
      assert.deepEqual(snapshot(ctx.stateDir), before, `${where}: doctor changed nothing in the state directory`)
      assert.equal(made.git('status', '--porcelain'), '', `${where}: the working tree is untouched`)
    }
  })

  test('fails when a covered file was changed outside ratchet, naming it', async () => {
    const { ctx } = await project()
    writeFileSync(ctx.paths.state(), `${readFileSync(ctx.paths.state(), 'utf8')}\n`)
    const report = await runDoctor(ctx, { commands: false })
    assert.deepEqual(failed(report), ['integrity'])
    assert.match(find(report, 'integrity').detail, /state\.json \(modified\).*ratchet trust/)
  })

  test('a state file or a task file that cannot be read is a failed check, not a crash', async () => {
    const broken = await project()
    writeFileSync(broken.ctx.paths.state(), '{ "version": 1,')
    const report = await runDoctor(broken.ctx, { commands: false })
    assert.deepEqual(failed(report), ['integrity', 'state'])
    assert.match(find(report, 'state').detail, /not valid JSON/)

    const ledger = await project()
    mkdirSync(ledger.ctx.paths.tasksDir(), { recursive: true })
    writeFileSync(ledger.ctx.paths.task('T0001'), 'not a task')
    const second = await runDoctor(ledger.ctx, { commands: false })
    assert.deepEqual(failed(second), ['integrity', 'branches'])
    assert.match(find(second, 'branches').detail, /could not be compared with the ledger/)
  })

  test('fails without an approved goal, and when GOAL.md changed after it was approved', async () => {
    const none = await project({ goal: false })
    const first = await runDoctor(none.ctx, { commands: false })
    assert.deepEqual(failed(first), ['goal'])
    assert.match(find(first, 'goal').detail, /goal approve/)

    const changed = await project()
    writeFileSync(changed.ctx.paths.goal(), '# Goal\n\nSomething else.\n')
    const second = await runDoctor(changed.ctx, { commands: false })
    assert.deepEqual(failed(second), ['goal'])
    assert.match(find(second, 'goal').detail, /changed after/)
  })

  test('reports integrationBranch checked out in a worktree as a failed check', async () => {
    const made = await project()
    made.git('worktree', 'add', '-q', join(made.root, 'human worktree'), 'ratchet/integration')
    const report = await runDoctor(made.ctx, { commands: false })
    assert.deepEqual(failed(report), ['integration-checkout'])
    assert.ok(find(report, 'integration-checkout').detail.includes('human worktree'))
  })

  test('fails when mainBranch does not exist, and runs no command for it', async () => {
    const { ctx } = await project({ config: { mainBranch: 'trunk' } })
    const report = await runDoctor(ctx)
    assert.deepEqual(failed(report), ['branches'])
    assert.match(find(report, 'branches').detail, /main branch trunk does not exist/)
    assert.equal(status(report, 'regression-run'), 'skip')
  })

  test('fails when a ratchet ref is not where the ledger says, or the integration branch is gone', async () => {
    const moved = await project()
    const other = moved.commit('a human commit')
    moved.git('update-ref', 'refs/heads/ratchet/integration', other)
    const report = await runDoctor(moved.ctx, { commands: false })
    assert.deepEqual(failed(report), ['branches'])
    assert.match(find(report, 'branches').detail, /refs\/heads\/ratchet\/integration is/)

    // The integration branch deleted after init: state.json still records its tip, so "ratchet init"
    // (which refuses an existing project) is not the remedy; restoring the branch at that tip is, then
    // "ratchet unhalt" for a tick that halted on the ref check (section 7.5 "Ref check"; review finding
    // integration-recovery-2, docs/review/g1-integration-verification-notes.md).
    const gone = await project()
    const tip = gone.git('rev-parse', 'refs/heads/ratchet/integration')
    gone.git('update-ref', '-d', 'refs/heads/ratchet/integration')
    const second = await runDoctor(gone.ctx, { commands: false })
    assert.deepEqual(failed(second), ['branches'])
    const detail = find(second, 'branches').detail
    // FLOW.md F19: a ratchet command, no longer "git branch" by hand.
    assert.ok(detail.includes(`state.json records its tip ${tip}: "ratchet restore" makes it again at that tip`), detail)
    assert.match(detail, /ratchet unhalt/)
    assert.doesNotMatch(detail, /ratchet init/)
  })

  test('an integration branch that is missing on a project whose state records no tip points at "ratchet init"', async () => {
    const never = await project()
    never.git('update-ref', '-d', 'refs/heads/ratchet/integration')
    const stored = JSON.parse(readFileSync(never.ctx.paths.state(), 'utf8'))
    never.ctx.integrity.write(never.ctx.paths.state(), `${JSON.stringify({ ...stored, integration: null }, null, 2)}\n`)
    const report = await runDoctor(never.ctx, { commands: false })
    assert.deepEqual(failed(report), ['branches'])
    assert.match(find(report, 'branches').detail, /does not exist \(run "ratchet init"\)/)
  })

  test('reports DECISIONS.md over brief.decisionsMaxChars as a warning', async () => {
    const { ctx } = await project({ config: { brief: { decisionsMaxChars: 40 } } })
    ctx.integrity.write(ctx.paths.decisions(), `# Decisions\n\n${'a long ruling '.repeat(10)}\n`)
    const report = await runDoctor(ctx, { commands: false })
    assert.equal(status(report, 'decisions'), 'warn')
    assert.match(find(report, 'decisions').detail, /consolidate/)
    assert.equal(report.ok, true)
  })

  test('warns while the supervisor is halted or paused', async () => {
    const { ctx } = await project()
    writeFileSync(ctx.paths.pause(), '')
    assert.match(find(await runDoctor(ctx, { commands: false }), 'sentinels').detail, /paused/)
    writeFileSync(ctx.paths.halt(), '')
    const report = await runDoctor(ctx, { commands: false })
    assert.equal(status(report, 'sentinels'), 'warn')
    assert.match(find(report, 'sentinels').detail, /halted/)
  })
})

describe('doctor: the DSH setup (section 12)', { concurrency: 4 }, () => {
  /**
   * A configured project whose runner "local" uses the overlay of its own state directory. The overlay,
   * when `plugins` is given, is sealed and inserts those plugin paths.
   */
  async function projectWithLocal(plugins, extra = {}) {
    // The overlay path depends on the state directory, which exists only once a project is made: open
    // the same repository again with a configuration that names it.
    const made = await project()
    const config = deep(JSON.parse(JSON.stringify(made.ctx.config)), {
      runners: { local: { preset: 'dsh', profile: 'headless', dshBin: NODE, patches: [made.ctx.paths.dshOverlay()], ...extra } },
    })
    const ctx = createContext({ repo: made.repo, stateDir: made.ctx.stateDir, config, env: made.ctx.env, log: () => {} })
    if (plugins !== null) {
      const rows = plugins.flatMap((file, index) => ['- insert:', `    - id: p${index}`, `      name: ${JSON.stringify(file)}`])
      ctx.integrity.write(ctx.paths.dshOverlay(), `${['- id: credentials', '  disabled: false', ...rows].join('\n')}\n`)
    }
    return { ...made, ctx }
  }

  /** A file that can stand in for a plugin's entry module. */
  function pluginFile(made) {
    const file = join(made.root, 'ratchet gate', 'index.js')
    mkdirSync(join(made.root, 'ratchet gate'), { recursive: true })
    writeFileSync(file, 'export const name = "x"\n')
    return file
  }

  test('passes when the overlay and the plugins it inserts exist', async () => {
    const probe = await makeProject()
    const made = await projectWithLocal([pluginFile(probe)])
    const report = await runDoctor(made.ctx, { commands: false })
    assert.equal(status(report, 'dsh local'), 'pass', find(report, 'dsh local')?.detail)
    assert.equal(status(report, 'runner local'), 'pass')
    assert.equal(find(report, 'dsh'), undefined)
    assert.equal(report.ok, true, doctorText(report))
  })

  test('fails when a dsh runner\'s patch file is missing', async () => {
    const made = await projectWithLocal(null)
    const report = await runDoctor(made.ctx, { commands: false })
    assert.ok(failed(report).includes('dsh local'))
    assert.match(find(report, 'dsh local').detail, /worker\.patch\.yml does not exist.*ratchet dsh setup/)
    assert.ok(failed(report).includes('integrity'), 'a patch file the configuration names must be sealed')
  })

  test('fails when the overlay inserts a plugin that does not exist: every run would stop at startup', async () => {
    const made = await projectWithLocal(['/no/such/ratchet-gate/index.js'])
    const report = await runDoctor(made.ctx, { commands: false })
    assert.deepEqual(failed(report), ['dsh local'])
    assert.match(find(report, 'dsh local').detail, /\/no\/such\/ratchet-gate\/index\.js, which does not exist/)
  })

  test('warns when requireCleanStart is switched off', async () => {
    const probe = await makeProject()
    const made = await projectWithLocal([pluginFile(probe)], { requireCleanStart: false })
    const report = await runDoctor(made.ctx, { commands: false })
    assert.equal(status(report, 'dsh local'), 'warn')
    assert.equal(report.ok, true)
  })
})

describe('doctor: the steward\'s survivor tests (NX-7, QUALITY.md Q6)', { concurrency: 4 }, () => {
  const STEWARD = { stewardship: { enabled: true }, project: { protected: ['test/**'] } }
  const SOURCES = { ...FILES, 'src/value.mjs': 'export const value = 1\n' }
  const timed = (ctx, seconds) => ctx.journal.append('suite.measured', { commit: 'c', state: 'pass', ms: seconds * 1000, passCount: 1 })

  test('fails when a source file has no stewardship.tests.map entry and the suite is slower than mutation.maxSuiteSeconds', async () => {
    const { ctx } = await project({ config: STEWARD, files: SOURCES })
    timed(ctx, 744)
    const report = await runDoctor(ctx, { commands: false })
    assert.deepEqual(failed(report), ['stewardship-tests'])
    assert.match(find(report, 'stewardship-tests').detail, /src\/value\.mjs.*744 s.*maxSuiteSeconds \(120 s\)/)
  })

  test('passes when the map covers every source file, or the suite is quick; warns while the suite was never timed; says nothing with stewardship off', async () => {
    const covered = await project({ config: { ...STEWARD, stewardship: { enabled: true, tests: { map: [{ sources: ['src/**'], cmd: 'true', timeoutSec: 10 }] } } }, files: SOURCES })
    timed(covered.ctx, 744)
    assert.equal(status(await runDoctor(covered.ctx, { commands: false }), 'stewardship-tests'), 'pass')
    const quick = await project({ config: STEWARD, files: SOURCES })
    timed(quick.ctx, 30)
    assert.equal(status(await runDoctor(quick.ctx, { commands: false }), 'stewardship-tests'), 'pass')
    const untimed = await project({ config: STEWARD, files: SOURCES })
    assert.equal(status(await runDoctor(untimed.ctx, { commands: false }), 'stewardship-tests'), 'warn')
    const off = await project({ config: { project: { protected: ['test/**'] } }, files: SOURCES })
    timed(off.ctx, 744)
    assert.equal(status(await runDoctor(off.ctx, { commands: false }), 'stewardship-tests'), null)
  })
})

describe('doctor: the report as text', { concurrency: 4 }, () => {
  test('one line per check and a summary that counts failures and warnings', () => {
    const text = doctorText({
      failed: 1,
      warnings: 2,
      checks: [
        { id: 'git', status: 'pass', detail: 'git 2.47.0' },
        { id: 'protected', status: 'fail', detail: 'project.protected is empty' },
        { id: 'verification', status: 'warn', detail: 'off' },
        { id: 'regression', status: 'warn', detail: 'exit' },
        { id: 'setup', status: 'skip', detail: 'not configured' },
      ],
    })
    assert.deepEqual(text.split('\n'), [
      'ok   git: git 2.47.0',
      'FAIL protected: project.protected is empty',
      'warn verification: off',
      'warn regression: exit',
      'skip setup: not configured',
      'doctor: 1 check(s) failed, 2 warning(s)',
      '',
    ])
    assert.ok(doctorText({ failed: 0, warnings: 0, checks: [] }).includes('no check failed'))
  })
})
