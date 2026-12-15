import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { after, describe, test } from 'node:test'
import { createManualClock } from '../../src/clock.mjs'
import { initConfig } from '../../src/config.mjs'
import { createContext } from '../../src/context.mjs'
import { RatchetError, exitCodeFor } from '../../src/errors.mjs'
import {
  CLEAN_START_PHRASES, DSH_MIN_KILL_GRACE_SECONDS, ROLES, buildInvocation, classifyEnd, createIo, createStreamParser,
  formatReportsCost, formatReportsExitStatus, getRunner, removeIo, roleEnvironment, runnerKillGraceSeconds, runnerProgram, startRunner, steerSettings,
} from '../../src/runners.mjs'

const created = []
/** A fresh directory whose name contains spaces. */
function tmp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet runners test ')))
  created.push(dir)
  return dir
}
after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

const NODE = process.execPath

/** An environment without anything the test runner itself was given. */
function cleanEnv(extra = {}) {
  const env = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith('RATCHET_') && !name.startsWith('GIT_') && !name.startsWith('DSH_')) env[name] = value
  }
  return { ...env, ...extra }
}

/**
 * A project context over temporary directories (no git repository is needed by the runner module).
 * @param {{ runners?: object, config?: object, env?: object }} [options]
 */
function makeCtx({ runners = {}, config = {}, env = cleanEnv() } = {}) {
  const root = tmp()
  const repo = join(root, 'my repo')
  const stateDir = join(repo, '.ratchet')
  const cwd = join(root, 'work root', 'scratch', 'role dir')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  const logs = []
  const ctx = createContext({
    repo,
    stateDir,
    config: { ...initConfig(), worktreeRoot: join(root, 'work root'), runners, ...config },
    env,
    clock: createManualClock(),
    log: (level, message) => logs.push([level, message]),
  })
  return { ctx, root, cwd, logs }
}

const DSH = { preset: 'dsh', profile: 'headless', dshBin: '/opt/dsh app/bin/dsh' }
const CLAUDE = { preset: 'claude', model: 'claude-test-1' }

/** Build an invocation for a role with a fresh I/O directory. */
function invoke(ctx, cwd, runner, { role = 'worker', taskId = 'T0001', attempt = 2, prompt = 'the brief', guidanceCode = null } = {}) {
  const io = createIo(ctx, { role, taskId: role === 'worker' || role === 'verifier' ? taskId : null, attempt: role === 'worker' || role === 'verifier' ? attempt : null, guidanceCode })
  return { io, invocation: buildInvocation(ctx, { runner, role, cwd, io, prompt, taskId, attempt }) }
}

const ratchetVars = (env) => Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith('RATCHET_')))

describe('runner definitions', () => {
  test('getRunner returns the normalized definition and refuses an unknown name', () => {
    const { ctx } = makeCtx({ runners: { local: DSH } })
    assert.equal(getRunner(ctx.config, 'local').profile, 'headless')
    for (const name of ['missing', '', null, 'toString']) {
      assert.throws(() => getRunner(ctx.config, name), (error) => {
        assert.ok(error instanceof RatchetError)
        assert.equal(error.code, 'E_NOT_FOUND_RUNNER')
        assert.equal(exitCodeFor(error), 3)
        return true
      })
    }
  })

  test('only claude-stream-json can report a cost', () => {
    assert.equal(formatReportsCost('claude-stream-json'), true)
    assert.equal(formatReportsCost('dsh-json'), false)
    assert.equal(formatReportsCost('text'), false)
  })

  test('runnerProgram names the binary of each preset', () => {
    const { ctx } = makeCtx({ runners: { d: DSH, c: { ...CLAUDE, claudeBin: '/usr/local/bin/claude' }, x: { preset: 'command', format: 'text', argv: ['/bin/echo', 'hi'] } } })
    assert.equal(runnerProgram(ctx.config.runners.d), '/opt/dsh app/bin/dsh')
    assert.equal(runnerProgram(ctx.config.runners.c), '/usr/local/bin/claude')
    assert.equal(runnerProgram(ctx.config.runners.x), '/bin/echo')
  })

  test('the kill grace of a dsh runner is at least 8 seconds; other presets use monitor.killGraceSeconds', () => {
    assert.equal(DSH_MIN_KILL_GRACE_SECONDS, 8)
    const short = makeCtx({ runners: { d: DSH, c: CLAUDE }, config: { monitor: { killGraceSeconds: 1 } } }).ctx
    assert.equal(runnerKillGraceSeconds(short.config, short.config.runners.d), 8)
    assert.equal(runnerKillGraceSeconds(short.config, short.config.runners.c), 1)
    const long = makeCtx({ runners: { d: DSH }, config: { monitor: { killGraceSeconds: 20 } } }).ctx
    assert.equal(runnerKillGraceSeconds(long.config, long.config.runners.d), 20)
  })
})

describe('the role I/O directory', () => {
  test('createIo makes a new directory under the work root that holds only an empty out/ (and a worker an empty inbox/, 11.5)', () => {
    const { ctx } = makeCtx()
    const io = createIo(ctx, { role: 'worker', taskId: 'T0001', attempt: 3 })
    assert.equal(dirname(io.dir), ctx.paths.ioRoot())
    assert.ok(io.dir.startsWith(`${ctx.workRoot}/`))
    assert.ok(!io.dir.startsWith(`${ctx.stateDir}/`) && !io.dir.startsWith(`${ctx.repo}/`))
    assert.deepEqual(readdirSync(io.dir).sort(), ['inbox', 'out'])
    assert.equal(io.inbox, join(io.dir, 'inbox'))
    assert.deepEqual(readdirSync(io.inbox), [])
    const planner = createIo(ctx, { role: 'planner' })
    assert.deepEqual([readdirSync(planner.dir), planner.inbox], [['out'], null], 'only a worker has an inbox')
    assert.deepEqual(readdirSync(io.outDir), [])
    assert.equal(io.outDir, join(io.dir, 'out'))
    assert.equal(io.taskFile, join(io.dir, 'task.json'))
    assert.equal(io.reportFile, join(io.dir, 'report.json'))
    assert.equal(io.promptFile, join(io.dir, 'prompt.md'))
    assert.equal(io.diffFile, join(io.dir, 'diff.patch'))
    assert.deepEqual(
      (({ kind, taskId, attempt, purpose }) => ({ kind, taskId, attempt, purpose }))(ctx.paths.describeWorkDir(io.dir)),
      { kind: 'io', taskId: 'T0001', attempt: 3, purpose: 'worker' },
    )
    assert.ok(Object.isFrozen(io))
  })

  test('no two invocations share a directory, not even for the same task, attempt and role', () => {
    const { ctx } = makeCtx()
    const dirs = new Set()
    for (let i = 0; i < 5; i += 1) dirs.add(createIo(ctx, { role: 'verifier', taskId: 'T0001', attempt: 1 }).dir)
    dirs.add(createIo(ctx, { role: 'worker', taskId: 'T0001', attempt: 1 }).dir)
    dirs.add(createIo(ctx, { role: 'planner' }).dir)
    dirs.add(createIo(ctx, { role: 'verifier', taskId: 'CANARY', attempt: 0, purpose: 'canary' }).dir)
    assert.equal(dirs.size, 8)
  })

  test('createIo refuses an unknown role and a malformed task id', () => {
    const { ctx } = makeCtx()
    assert.throws(() => createIo(ctx, { role: 'reviewer' }), TypeError)
    assert.throws(() => createIo(ctx, { role: 'worker', taskId: '../x', attempt: 1 }), (error) => error.code === 'E_USAGE_PATH')
  })

  test('removeIo removes the directory and tolerates one that is gone', () => {
    const { ctx } = makeCtx()
    const io = createIo(ctx, { role: 'auditor' })
    writeFileSync(join(io.outDir, 'audit.json'), '{}')
    removeIo(io)
    assert.equal(existsSync(io.dir), false)
    removeIo(io)
  })
})

describe('the dsh preset (section 12.1)', () => {
  test('argv: launcher flags first, then --json, permission mode, approval policy, the add-dirs with the I/O directory, and "-"', () => {
    const { ctx, cwd } = makeCtx({
      runners: { local: { ...DSH, patches: ['/abs/overlay one.yml', '/abs/two.yml'], addDirs: ['/abs/shared cache'], permissionMode: 'workspace-write', approvalPolicy: 'never' } },
    })
    const { io, invocation } = invoke(ctx, cwd, 'local', { prompt: 'do the task' })
    assert.deepEqual(invocation.argv, [
      '/opt/dsh app/bin/dsh',
      '--profile', 'headless',
      '--patch', '/abs/overlay one.yml',
      '--patch', '/abs/two.yml',
      '--json',
      '--permission-mode', 'workspace-write',
      '--approval-policy', 'never',
      '--add-dir', '/abs/shared cache',
      '--add-dir', io.dir,
      '-',
    ])
    assert.equal(invocation.stdin, 'do the task', 'the brief goes to stdin')
    assert.equal(invocation.format, 'dsh-json')
    assert.equal(invocation.preset, 'dsh')
    assert.equal(invocation.promptFile, null)
    assert.equal(invocation.requireCleanStart, true)
  })

  test('argv without patches or extra add-dirs still adds the I/O directory', () => {
    const { ctx, cwd } = makeCtx({ runners: { local: { ...DSH, permissionMode: 'read-only', approvalPolicy: 'ask' } } })
    const { io, invocation } = invoke(ctx, cwd, 'local')
    assert.deepEqual(invocation.argv, [
      '/opt/dsh app/bin/dsh', '--profile', 'headless', '--json', '--permission-mode', 'read-only', '--approval-policy', 'ask', '--add-dir', io.dir, '-',
    ])
  })

  test('DSH_TELEMETRY_DISABLED=1 is set unless the runner env sets that name', () => {
    const inherited = cleanEnv({ DSH_TELEMETRY_DISABLED: '' })
    const plain = makeCtx({ runners: { local: DSH }, env: inherited })
    assert.equal(invoke(plain.ctx, plain.cwd, 'local').invocation.env.DSH_TELEMETRY_DISABLED, '1')

    const viaConfig = makeCtx({ runners: { local: DSH }, config: { env: { DSH_TELEMETRY_DISABLED: 'from-config' } } })
    assert.equal(invoke(viaConfig.ctx, viaConfig.cwd, 'local').invocation.env.DSH_TELEMETRY_DISABLED, '1', 'only the runner env overrides it')

    const own = makeCtx({ runners: { local: { ...DSH, env: { DSH_TELEMETRY_DISABLED: '' } } } })
    assert.equal(invoke(own.ctx, own.cwd, 'local').invocation.env.DSH_TELEMETRY_DISABLED, '')

    const other = makeCtx({ runners: { c: CLAUDE } })
    assert.equal('DSH_TELEMETRY_DISABLED' in invoke(other.ctx, other.cwd, 'c').invocation.env, false, 'only the dsh preset sets it')
  })

  test('the effective kill grace is at least 8 seconds and requireCleanStart follows the runner', () => {
    const { ctx, cwd } = makeCtx({ runners: { a: DSH, b: { ...DSH, requireCleanStart: false } }, config: { monitor: { killGraceSeconds: 2 } } })
    assert.equal(invoke(ctx, cwd, 'a').invocation.killGraceSeconds, 8)
    assert.equal(invoke(ctx, cwd, 'a').invocation.requireCleanStart, true)
    assert.equal(invoke(ctx, cwd, 'b').invocation.requireCleanStart, false)
  })

  test('the three clean-start phrases are the documented ones', () => {
    assert.deepEqual([...CLEAN_START_PHRASES], ['did not activate', 'disabling profile plugin row', 'skipping profile bundle'])
  })
})

describe('the claude preset', () => {
  test('argv: -p, --output-format stream-json, --verbose, --model, and the I/O directory as an add-dir', () => {
    const { ctx, cwd } = makeCtx({ runners: { c: CLAUDE } })
    const { io, invocation } = invoke(ctx, cwd, 'c', { role: 'verifier', prompt: 'verify it' })
    assert.deepEqual(invocation.argv, ['claude', '-p', '--output-format', 'stream-json', '--verbose', '--model', 'claude-test-1', '--add-dir', io.dir, '--settings', steerSettings(null, null, { taskFile: io.taskFile })])
    assert.equal(invocation.stdin, 'verify it')
    assert.equal(invocation.format, 'claude-stream-json')
    assert.equal(invocation.requireCleanStart, false)
    assert.equal(invocation.killGraceSeconds, ctx.config.monitor.killGraceSeconds)
  })

  test('argv: the optional flags appear only when configured, extraArgs last', () => {
    const { ctx, cwd } = makeCtx({
      runners: { c: { ...CLAUDE, claudeBin: '/opt/claude code/claude', permissionMode: 'acceptEdits', allowedTools: ['Read', 'Edit', 'Bash'], extraArgs: ['--max-turns', '40'] } },
    })
    const { io, invocation } = invoke(ctx, cwd, 'c', { guidanceCode: 'K7Q2-M9XD' })
    assert.deepEqual(invocation.argv, [
      '/opt/claude code/claude', '-p', '--output-format', 'stream-json', '--verbose', '--model', 'claude-test-1',
      '--permission-mode', 'acceptEdits', '--allowedTools', 'Read,Edit,Bash', '--add-dir', io.dir,
      // Section 11.5: a worker run registers the guidance hooks with its inbox and its try's code; FLOW.md F23:
      // and the trespass refusal with its task file.
      '--settings', steerSettings(io.inbox, 'K7Q2-M9XD', { taskFile: io.taskFile }),
      '--max-turns', '40',
    ])
    // A worker run without a try code (a canary, say) has no channel, so no guidance hooks; the refusal stays.
    const uncoded = invoke(ctx, cwd, 'c', { attempt: 3 })
    const settings = JSON.parse(uncoded.invocation.argv[uncoded.invocation.argv.indexOf('--settings') + 1])
    assert.deepEqual(Object.keys(settings.hooks), ['PreToolUse'])
    assert.equal(settings.hooks.PreToolUse[0].matcher, '*')
    assert.ok(settings.hooks.PreToolUse[0].hooks[0].command.endsWith(` 'pre-tool-use' '${uncoded.io.taskFile}'`))
    // With the trespass monitor off there is nothing to refuse, so a worker without a code gets no hooks.
    const off = makeCtx({ runners: { c: CLAUDE }, config: { monitor: { ...initConfig().monitor, trespass: false } } })
    assert.ok(!invoke(off.ctx, off.cwd, 'c', { attempt: 3 }).invocation.argv.includes('--settings'))
  })
})

describe('the command preset', () => {
  test('{cwd}, {promptFile} and {outDir} are replaced in every token, every occurrence, and nothing else is', () => {
    const { ctx, cwd } = makeCtx({
      runners: { x: { preset: 'command', format: 'text', argv: ['/bin/agent', '--dir={cwd}', '{promptFile}', '{outDir}/a:{outDir}/b', '{unknown}', '{CWD}', '$1 {cwd}'] } },
    })
    const { io, invocation } = invoke(ctx, cwd, 'x', { role: 'planner' })
    assert.deepEqual(invocation.argv, ['/bin/agent', `--dir=${cwd}`, io.promptFile, `${io.outDir}/a:${io.outDir}/b`, '{unknown}', '{CWD}', `$1 ${cwd}`])
    assert.equal(invocation.promptFile, io.promptFile, 'the prompt has to be written to the file the argv names')
    assert.equal(invocation.stdin, 'the brief', 'the prompt is on stdin unless stdin is "none"')
    assert.equal(invocation.format, 'text')
  })

  test('stdin "none" gives the process no stdin text, and a runner without {promptFile} needs no prompt file', () => {
    const { ctx, cwd } = makeCtx({ runners: { x: { preset: 'command', format: 'dsh-json', argv: ['/bin/agent', '{cwd}'], stdin: 'none' } } })
    const { invocation } = invoke(ctx, cwd, 'x')
    assert.equal(invocation.stdin, null)
    assert.equal(invocation.promptFile, null)
  })

  test('a replaced value is not scanned again', () => {
    const { ctx, root } = makeCtx({ runners: { x: { preset: 'command', format: 'text', argv: ['/bin/agent', '{cwd}'] } } })
    const odd = join(root, 'dir {outDir} $& name')
    mkdirSync(odd)
    const { invocation } = invoke(ctx, odd, 'x', { role: 'auditor' })
    assert.deepEqual(invocation.argv, ['/bin/agent', odd])
  })
})

describe('the role environment (section 3)', () => {
  const enclosing = {
    RATCHET_STATE: '/elsewhere/.ratchet', RATCHET_ROLE: 'worker', RATCHET_TASK_ID: 'OUTER', RATCHET_ATTEMPT: '9',
    RATCHET_OUT_DIR: '/outer/out', RATCHET_TASK_FILE: '/outer/task.json', RATCHET_REPORT_FILE: '/outer/report.json',
    RATCHET_FAKE_NOW: '2026-01-01', RATCHET_TEST: '1', RATCHET_FAULT: 'after-lease',
  }

  test('a worker gets exactly RATCHET_ROLE, TASK_ID, ATTEMPT, OUT_DIR, TASK_FILE, REPORT_FILE and INBOX', () => {
    const { ctx, cwd } = makeCtx({ runners: { c: CLAUDE }, env: cleanEnv(enclosing) })
    const { io, invocation } = invoke(ctx, cwd, 'c', { role: 'worker', taskId: 'T0007', attempt: 3 })
    assert.deepEqual(ratchetVars(invocation.env), {
      RATCHET_ROLE: 'worker',
      RATCHET_TASK_ID: 'T0007',
      RATCHET_ATTEMPT: '3',
      RATCHET_OUT_DIR: join(io.dir, 'out'),
      RATCHET_TASK_FILE: join(io.dir, 'task.json'),
      RATCHET_REPORT_FILE: join(io.dir, 'report.json'),
      RATCHET_INBOX: join(io.dir, 'inbox'),
    })
  })

  test('a verifier gets the task id and attempt but no task or report file; a canary is CANARY and 0', () => {
    const { ctx, cwd } = makeCtx({ runners: { c: CLAUDE }, env: cleanEnv(enclosing) })
    const real = invoke(ctx, cwd, 'c', { role: 'verifier', taskId: 'T0007', attempt: 3 })
    assert.deepEqual(ratchetVars(real.invocation.env), { RATCHET_ROLE: 'verifier', RATCHET_TASK_ID: 'T0007', RATCHET_ATTEMPT: '3', RATCHET_OUT_DIR: real.io.outDir })
    const canary = invoke(ctx, cwd, 'c', { role: 'verifier', taskId: 'CANARY', attempt: 0 })
    assert.deepEqual(ratchetVars(canary.invocation.env), { RATCHET_ROLE: 'verifier', RATCHET_TASK_ID: 'CANARY', RATCHET_ATTEMPT: '0', RATCHET_OUT_DIR: canary.io.outDir })
  })

  test('a planner and an auditor get only RATCHET_ROLE and RATCHET_OUT_DIR, whatever the supervisor inherited', () => {
    const { ctx, cwd } = makeCtx({ runners: { c: CLAUDE }, env: cleanEnv(enclosing) })
    for (const role of ['planner', 'auditor']) {
      const { io, invocation } = invoke(ctx, cwd, 'c', { role })
      assert.deepEqual(ratchetVars(invocation.env), { RATCHET_ROLE: role, RATCHET_OUT_DIR: io.outDir })
    }
  })

  test('a dsh planner, verifier or auditor gets RATCHET_TASK_FILE set to "", so a checkout .env cannot supply it', () => {
    // DSH's launcher copies <cwd>/.env into the environment only for names that are unset, and these
    // roles run in a checkout of agent-written files: a set-but-blank name keeps ratchet-gate inert.
    const env = cleanEnv(enclosing)
    const { ctx, cwd } = makeCtx({ runners: { d: DSH, overrides: { ...DSH, env: { RATCHET_TASK_FILE: '/runner/env/task.json' } } }, config: { env: { RATCHET_TASK_FILE: '/config/env/task.json' } }, env })
    for (const runner of ['d', 'overrides']) {
      const verifier = invoke(ctx, cwd, runner, { role: 'verifier', taskId: 'T0007', attempt: 3 })
      assert.deepEqual(ratchetVars(verifier.invocation.env), {
        RATCHET_ROLE: 'verifier', RATCHET_TASK_ID: 'T0007', RATCHET_ATTEMPT: '3', RATCHET_OUT_DIR: verifier.io.outDir, RATCHET_TASK_FILE: '',
      }, `${runner}: the role variables come last, so no configured env replaces the blank value`)
      for (const role of ['planner', 'auditor']) {
        const { io, invocation } = invoke(ctx, cwd, runner, { role })
        assert.deepEqual(ratchetVars(invocation.env), { RATCHET_ROLE: role, RATCHET_OUT_DIR: io.outDir, RATCHET_TASK_FILE: '' }, `${runner} ${role}`)
      }
    }
    // A dsh worker still gets its real task and report files.
    const worker = invoke(ctx, cwd, 'd', { role: 'worker', taskId: 'T0007', attempt: 3 })
    assert.equal(worker.invocation.env.RATCHET_TASK_FILE, join(worker.io.dir, 'task.json'))
    assert.equal(worker.invocation.env.RATCHET_REPORT_FILE, join(worker.io.dir, 'report.json'))
    // Presets that never load the plugin are unchanged: no task file at all.
    const { ctx: other } = makeCtx({ runners: { c: CLAUDE, x: { preset: 'command', format: 'text', argv: ['/bin/agent'] } }, env })
    for (const runner of ['c', 'x']) {
      const { invocation } = invoke(other, cwd, runner, { role: 'auditor' })
      assert.equal('RATCHET_TASK_FILE' in invocation.env, false, runner)
    }
  })

  test('a worker or verifier without a task id or attempt is a caller bug', () => {
    const { ctx, cwd } = makeCtx({ runners: { c: CLAUDE } })
    const io = createIo(ctx, { role: 'planner' })
    for (const role of ['worker', 'verifier']) {
      assert.throws(() => buildInvocation(ctx, { runner: 'c', role, cwd, io, prompt: 'p' }), TypeError)
      assert.throws(() => buildInvocation(ctx, { runner: 'c', role, cwd, io, prompt: 'p', taskId: 'T1', attempt: -1 }), TypeError)
    }
    assert.throws(() => buildInvocation(ctx, { runner: 'c', role: 'boss', cwd, io, prompt: 'p' }), TypeError)
    assert.throws(() => buildInvocation(ctx, { runner: 'c', role: 'planner', cwd, io, prompt: null }), TypeError)
    assert.deepEqual([...ROLES], ['worker', 'planner', 'verifier', 'auditor', 'coach', 'manager'])
  })

  test('no path inside the state directory reaches the environment', () => {
    const { ctx, cwd } = makeCtx({ runners: { c: CLAUDE } })
    const stateDir = ctx.stateDir
    const env = cleanEnv({
      RATCHET_STATE: stateDir,
      PWD: stateDir,
      OLDPWD: join(stateDir, 'tasks'),
      MY_NOTES: `see ${join(stateDir, 'heldout', 'secret.mjs')} for the answers`,
      INIT_CWD: stateDir,
      SIBLING: `${stateDir}-backup/file`,
      PATH: [join(stateDir, 'bin'), '/usr/bin', '/bin'].join(delimiter),
    })
    const again = createContext({ repo: ctx.repo, stateDir, config: { ...initConfig(), worktreeRoot: ctx.workRoot, runners: { c: CLAUDE } }, env, clock: createManualClock(), log: () => {} })
    const { invocation } = invoke(again, cwd, 'c')
    for (const [name, value] of Object.entries(invocation.env)) {
      assert.ok(!value.includes(`${stateDir}/`) && value !== stateDir, `${name} names the state directory: ${value}`)
    }
    assert.equal(invocation.env.PWD, cwd, 'PWD is the working directory')
    assert.equal('OLDPWD' in invocation.env, false)
    assert.equal('MY_NOTES' in invocation.env, false)
    assert.equal('INIT_CWD' in invocation.env, false)
    assert.equal(invocation.env.SIBLING, `${stateDir}-backup/file`, 'a sibling directory with a longer name is not the state directory')
    assert.equal(invocation.env.PATH, ['/usr/bin', '/bin'].join(delimiter), 'PATH keeps its other entries')
  })

  test('on macOS the spelling of the state directory without /private is dropped as well', { skip: !realpathSync(tmpdir()).startsWith('/private/') }, () => {
    const { ctx, cwd } = makeCtx({ runners: { c: CLAUDE } })
    const short = ctx.stateDir.replace(/^\/private/, '')
    const env = cleanEnv({ SHORT_SPELLING: join(short, 'state.json') })
    const again = createContext({ repo: ctx.repo, stateDir: ctx.stateDir, config: { ...initConfig(), worktreeRoot: ctx.workRoot, runners: { c: CLAUDE } }, env, clock: createManualClock(), log: () => {} })
    const { invocation } = invoke(again, cwd, 'c')
    assert.equal('SHORT_SPELLING' in invocation.env, false)
    for (const value of Object.values(invocation.env)) assert.ok(!value.includes(short))
  })

  test('layers: config.env, then the runner env, then the role variables, which nothing overrides', () => {
    const { ctx, cwd } = makeCtx({
      runners: { c: { ...CLAUDE, env: { SHARED: 'from-runner', ONLY_RUNNER: 'r', RATCHET_ROLE: 'auditor', RATCHET_OUT_DIR: '/somewhere/else' } } },
      config: { env: { SHARED: 'from-config', ONLY_CONFIG: 'c' } },
      env: cleanEnv({ SHARED: 'inherited', INHERITED_ONLY: 'i' }),
    })
    const { io, invocation } = invoke(ctx, cwd, 'c')
    assert.equal(invocation.env.SHARED, 'from-runner')
    assert.equal(invocation.env.ONLY_RUNNER, 'r')
    assert.equal(invocation.env.ONLY_CONFIG, 'c')
    assert.equal(invocation.env.INHERITED_ONLY, 'i')
    assert.equal(invocation.env.RATCHET_ROLE, 'worker')
    assert.equal(invocation.env.RATCHET_OUT_DIR, io.outDir)
  })

  test('roleEnvironment is the environment buildInvocation uses', () => {
    const { ctx, cwd } = makeCtx({ runners: { c: CLAUDE } })
    const io = createIo(ctx, { role: 'auditor' })
    const env = roleEnvironment(ctx, { runner: ctx.config.runners.c, role: 'auditor', cwd, io })
    assert.deepEqual(env, buildInvocation(ctx, { runner: 'c', role: 'auditor', cwd, io, prompt: '' }).env)
  })
})

// -------------------------------------------------------------------------------------------------
// Stream formats (section 13)
// -------------------------------------------------------------------------------------------------

/** Feed objects or raw strings to a parser as lines; returns every normalized event. */
function feed(parser, lines) {
  return lines.flatMap((line) => parser.line(typeof line === 'string' ? line : JSON.stringify(line)))
}

describe('dsh-json (section 13.1)', () => {
  test('the result of the check tool carries the state it reported, and nothing else of a result is kept (QUALITY.md Q12)', () => {
    const parser = createStreamParser('dsh-json')
    const results = feed(parser, [
      { type: 'tool_call', callId: 'c1', tool: 'ratchet_run_check', input: { id: 'check' } },
      { type: 'tool_result', callId: 'c1', status: 'completed', result: '{"id":"check","state":"fail","exitCode":1}' },
      { type: 'tool_call', callId: 'c2', tool: 'mcp__gate__ratchet_run_check', input: {} },
      { type: 'tool_result', callId: 'c2', status: 'completed', result: '{"id":"check","state":"pass"}' },
      { type: 'tool_call', callId: 'c3', tool: 'read', input: { file_path: 'a' } },
      { type: 'tool_result', callId: 'c3', status: 'completed', result: '{"state":"pass"}' },
      { type: 'tool_call', callId: 'c4', tool: 'ratchet_run_check', input: {} },
      { type: 'tool_result', callId: 'c4', status: 'error', result: '{"state":"pass"}', error: { name: 'E', code: 'C', reason: 'no' } },
    ]).filter((event) => event.type === 'tool_result')
    assert.deepEqual(results.map((event) => event.checkState ?? null), ['fail', 'pass', null, null])
    assert.equal(formatReportsExitStatus('claude-stream-json'), true)
    assert.equal(formatReportsExitStatus('dsh-json'), false)
    assert.equal(formatReportsExitStatus('text'), false)
  })

  test('the result of a shell call carries the end of its output, for an echoed exit status (QUALITY.md Q12)', () => {
    const long = `${'x'.repeat(5000)}\nexit=0`
    const results = feed(createStreamParser('dsh-json'), [
      { type: 'tool_call', callId: 'c1', tool: 'bash', input: { command: 'node test/check.mjs; echo "exit=$?"' } },
      { type: 'tool_result', callId: 'c1', status: 'completed', result: 'ok\nexit=0' },
      { type: 'tool_call', callId: 'c2', tool: 'bash', input: { command: 'make' } },
      { type: 'tool_result', callId: 'c2', status: 'completed', result: long },
      { type: 'tool_call', callId: 'c3', tool: 'read', input: { file_path: 'a' } },
      { type: 'tool_result', callId: 'c3', status: 'completed', result: 'exit=0' },
      { type: 'tool_call', callId: 'c4', tool: 'bash', input: { command: 'false' } },
      { type: 'tool_result', callId: 'c4', status: 'error', result: 'exit=1', error: { name: 'E', code: 'C', reason: 'no' } },
    ]).filter((event) => event.type === 'tool_result')
    assert.equal(results[0].outputTail, 'ok\nexit=0')
    assert.equal(results[1].outputTail.length, 4000)
    assert.equal(results[1].outputTail.endsWith('\nexit=0'), true)
    assert.equal('outputTail' in results[2], false, 'only a shell call')
    assert.equal('outputTail' in results[3], false, 'a failed call carries its text as errorText')
  })

  test('a run is parsed into tool calls, results, text, usage and the final event', () => {
    const parser = createStreamParser('dsh-json')
    const events = feed(parser, [
      { type: 'session', sessionId: 's1', cwd: '/x' },
      { type: 'status', phase: 'turn_start', turn: 1 },
      { type: 'status', phase: 'step_start', turn: 1, step: 1 },
      { type: 'thinking', text: 'hmm' },
      { type: 'text', text: 'I will read the file.' },
      { type: 'tool_call', callId: 'c1', tool: 'read', input: { file_path: 'a.txt' } },
      { type: 'tool_result', callId: 'c1', status: 'completed', result: 'content' },
      { type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5 } },
      { type: 'status', phase: 'step_start', turn: 1, step: 2 },
      { type: 'tool_call', callId: 'c2', tool: 'bash', input: 'not json {' },
      { type: 'tool_result', callId: 'c2', status: 'error', result: 'Error: boom', error: { name: 'ToolError', code: 'X', reason: 'boom happened' } },
      { type: 'text', text: 'Done.' },
      { type: 'status', phase: 'step_end', turn: 1, step: 2, usage: { inputTokens: 50, outputTokens: 10, cacheWriteTokens: 7, totalTokens: 60 } },
      { type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } },
      { type: 'final', sessionId: 's1', reason: { kind: 'completed' }, text: 'All done.' },
    ])
    assert.deepEqual(events, [
      { type: 'text', text: 'I will read the file.' },
      { type: 'tool_call', id: 'c1', name: 'read', input: { file_path: 'a.txt' }, truncated: false },
      { type: 'tool_result', id: 'c1', name: 'read', isError: false, errorText: null },
      { type: 'usage', tokens: { input: 100, output: 20, cacheRead: 5, cacheWrite: 0, total: 125 } },
      { type: 'tool_call', id: 'c2', name: 'bash', input: 'not json {', truncated: false },
      { type: 'tool_result', id: 'c2', name: 'bash', isError: true, errorText: 'boom happened' },
      { type: 'text', text: 'Done.' },
      { type: 'usage', tokens: { input: 50, output: 10, cacheRead: 0, cacheWrite: 7, total: 67 } },
      { type: 'final', text: 'All done.', completed: true, reason: 'completed' },
    ])
    assert.deepEqual(parser.summary(), {
      format: 'dsh-json',
      completed: true,
      sawFinal: true,
      finalReason: 'completed',
      finalText: 'All done.',
      toolCalls: 2,
      toolErrors: 1,
      usage: { tokens: { input: 150, output: 30, cacheRead: 5, cacheWrite: 7, total: 192 } },
      errors: [],
      malformedLines: 0,
      outstanding: 0,
    })
  })

  test("a tool error's text is error.reason, else result", () => {
    const parser = createStreamParser('dsh-json')
    const events = feed(parser, [
      { type: 'tool_call', callId: 'a', tool: 'bash', input: {} },
      { type: 'tool_result', callId: 'a', status: 'error', result: 'Error: from result', error: { name: 'E', code: 'C' } },
      { type: 'tool_call', callId: 'b', tool: 'bash', input: {} },
      { type: 'tool_result', callId: 'b', status: 'error', result: 'Error: from result', error: { name: 'E', code: 'C', reason: 'from reason' } },
      { type: 'tool_call', callId: 'c', tool: 'bash', input: {} },
      { type: 'tool_result', callId: 'c', status: 'error' },
    ]).filter((e) => e.type === 'tool_result')
    assert.deepEqual(events.map((e) => e.errorText), ['Error: from result', 'from reason', ''])
    assert.equal(parser.summary().toolErrors, 3)
  })

  test('completed only when the last final event says completed', () => {
    for (const [reason, completed] of [[{ kind: 'completed' }, true], [{ kind: 'error', error: { code: 'X', message: 'm' } }, false], [{ kind: 'max-tokens' }, false], [{ kind: 'aborted', reason: { kind: 'disposed' } }, false], [null, false], [{ kind: 'something-a-plugin-added' }, false]]) {
      const parser = createStreamParser('dsh-json')
      feed(parser, [{ type: 'final', sessionId: 's', reason, text: 't' }])
      assert.equal(parser.summary().completed, completed, JSON.stringify(reason))
      assert.equal(parser.summary().sawFinal, true)
    }
    const twice = createStreamParser('dsh-json')
    feed(twice, [{ type: 'final', reason: { kind: 'completed' }, text: 'first' }, { type: 'final', reason: { kind: 'error' }, text: 'second' }])
    assert.equal(twice.summary().completed, false, 'the last final event decides')
    assert.equal(twice.summary().finalText, 'second')
    assert.equal(twice.summary().finalReason, 'error')
  })

  test('without a final event nothing is completed and the final text is the last text written', () => {
    const parser = createStreamParser('dsh-json')
    feed(parser, [{ type: 'text', text: 'first' }, { type: 'text', text: 'last words' }, { type: 'error', message: 'session is not live' }])
    const summary = parser.summary()
    assert.equal(summary.completed, false)
    assert.equal(summary.sawFinal, false)
    assert.equal(summary.finalText, 'last words')
    assert.deepEqual(summary.errors, ['session is not live'])
    assert.deepEqual(summary.usage, {}, 'no usage sample, no tokens')
  })

  test('unknown types and fields are ignored; stray text and cut lines are counted, never parsed', () => {
    const parser = createStreamParser('dsh-json')
    const events = [
      ...feed(parser, [
        { type: 'brand_new_event', payload: 1 },
        { type: 'text', text: 'ok', somethingNew: true, truncated: true },
        'node_main.cc: Node.js environment variables are disabled',
        '',
        '   ',
        '[1, 2, 3]',
        '{"type": "text", "text": "unterminated',
        '"just a string"',
      ]),
      ...parser.line('{"type":"text","text":"cut by the splitter"}', { truncated: true }),
    ]
    assert.deepEqual(events, [{ type: 'text', text: 'ok' }])
    assert.equal(parser.summary().malformedLines, 5)
  })

  test('a tool call is outstanding until its result; a new step, a new turn or the final event settles lost results', () => {
    const parser = createStreamParser('dsh-json')
    feed(parser, [{ type: 'tool_call', callId: 'c1', tool: 'bash', input: {} }, { type: 'tool_call', callId: 'c2', tool: 'read', input: {} }])
    assert.equal(parser.summary().outstanding, 2)
    feed(parser, [{ type: 'tool_result', callId: 'c1', status: 'completed', result: 'ok' }])
    assert.equal(parser.summary().outstanding, 1)
    // The result of c2 never arrives (DSH does not project every result). step_end does not settle...
    assert.deepEqual(feed(parser, [{ type: 'status', phase: 'step_end', turn: 1, step: 1 }]), [])
    assert.equal(parser.summary().outstanding, 1)
    // ...the next step does: a model step cannot start while a call of the previous one is running.
    assert.deepEqual(feed(parser, [{ type: 'status', phase: 'step_start', turn: 1, step: 2 }]), [
      { type: 'tool_result', id: 'c2', name: 'read', isError: false, errorText: null, lost: true },
    ])
    assert.equal(parser.summary().outstanding, 0)
    assert.equal(parser.summary().toolErrors, 0)

    feed(parser, [{ type: 'tool_call', callId: 'c3', tool: 'bash', input: {} }])
    const atFinal = feed(parser, [{ type: 'final', reason: { kind: 'completed' }, text: '' }])
    assert.deepEqual(atFinal.map((e) => e.type), ['tool_result', 'final'])
    assert.equal(atFinal[0].lost, true)
    assert.equal(parser.summary().outstanding, 0)
    assert.deepEqual(parser.end(), [])
  })

  test('the end of the stream settles whatever is still outstanding', () => {
    const parser = createStreamParser('dsh-json')
    feed(parser, [{ type: 'tool_call', callId: 'c1', tool: 'bash', input: {} }])
    assert.deepEqual(parser.end(), [{ type: 'tool_result', id: 'c1', name: 'bash', isError: false, errorText: null, lost: true }])
    assert.equal(parser.summary().outstanding, 0)
    assert.equal(parser.summary().toolCalls, 1)
    assert.equal(parser.summary().toolErrors, 0)
  })

  test('a line degraded by the DSH size caps: a call without input is marked truncated, a result without callId closes nothing', () => {
    const parser = createStreamParser('dsh-json')
    const events = feed(parser, [
      { type: 'tool_call', callId: 'big', tool: 'write', truncated: true },
      { type: 'tool_result', truncated: true },
      { type: 'tool_call', truncated: true },
    ])
    assert.deepEqual(events, [
      { type: 'tool_call', id: 'big', name: 'write', input: undefined, truncated: true },
      { type: 'tool_result', id: null, name: '', isError: false, errorText: null },
      { type: 'tool_call', id: null, name: '', input: undefined, truncated: true },
    ])
    assert.equal(parser.summary().outstanding, 1, 'only the call with an id can be outstanding')
    assert.equal(parser.summary().toolCalls, 2)
  })
})

describe('claude-stream-json (section 13.2)', () => {
  test('assistant tool_use blocks are calls, user tool_result blocks are results, and the result line is final', () => {
    const parser = createStreamParser('claude-stream-json')
    const events = feed(parser, [
      { type: 'system', subtype: 'init', session_id: 's' },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'thinking', thinking: '...' }, { type: 'text', text: 'Reading.' }] } },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'a' } }] } },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu2', name: 'Bash', input: { command: 'false' } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'file text' }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu2', is_error: true, content: [{ type: 'text', text: 'Exit code 1' }, { type: 'image' }, { type: 'text', text: 'stderr: nope' }] }] } },
      { type: 'rate_limit_event' },
      { type: 'user', message: { content: 'a plain user message' } },
      { type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'Finished.' }] } },
      { type: 'result', subtype: 'success', is_error: false, result: 'The final answer.', total_cost_usd: 0.0731, num_turns: 3, usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 9000, cache_creation_input_tokens: 400 } },
    ])
    assert.deepEqual(events, [
      { type: 'text', text: 'Reading.' },
      { type: 'tool_call', id: 'tu1', name: 'Read', input: { file_path: 'a' }, truncated: false },
      { type: 'tool_call', id: 'tu2', name: 'Bash', input: { command: 'false' }, truncated: false },
      { type: 'tool_result', id: 'tu1', name: 'Read', isError: false, errorText: null },
      { type: 'tool_result', id: 'tu2', name: 'Bash', isError: true, errorText: 'Exit code 1\nstderr: nope' },
      { type: 'text', text: 'Finished.' },
      { type: 'usage', usd: 0.0731, tokens: { input: 1200, output: 300, cacheRead: 9000, cacheWrite: 400, total: 10900 } },
      { type: 'final', text: 'The final answer.', completed: true, reason: 'success' },
    ])
    const summary = parser.summary()
    assert.equal(summary.completed, true)
    assert.equal(summary.finalText, 'The final answer.')
    assert.equal(summary.toolCalls, 2)
    assert.equal(summary.toolErrors, 1)
    assert.deepEqual(summary.usage, { usd: 0.0731, tokens: { input: 1200, output: 300, cacheRead: 9000, cacheWrite: 400, total: 10900 } })
  })

  test('is_error decides, not subtype: an expired login reports subtype success with is_error true', () => {
    const parser = createStreamParser('claude-stream-json')
    feed(parser, [{ type: 'result', subtype: 'success', is_error: true, result: 'Failed to authenticate', total_cost_usd: 0 }])
    assert.equal(parser.summary().completed, false)
    assert.equal(parser.summary().finalText, 'Failed to authenticate')
    assert.deepEqual(parser.summary().usage, { usd: 0 })

    const missing = createStreamParser('claude-stream-json')
    feed(missing, [{ type: 'result', subtype: 'success', result: 'no is_error field' }])
    assert.equal(missing.summary().completed, false, 'is_error must be false, not merely absent')
  })

  test('a cost that is not a number is not a readable cost', () => {
    for (const cost of ['0.5', null, -1, Number.NaN]) {
      const parser = createStreamParser('claude-stream-json')
      feed(parser, [`{"type":"result","is_error":false,"result":"x","total_cost_usd":${typeof cost === 'number' && Number.isNaN(cost) ? '"NaN"' : JSON.stringify(cost)}}`])
      assert.equal('usd' in parser.summary().usage, false, String(cost))
    }
  })

  test('without a result line nothing is completed and the final text is the last assistant text', () => {
    const parser = createStreamParser('claude-stream-json')
    feed(parser, [{ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'thinking aloud' }] } }])
    assert.equal(parser.summary().completed, false)
    assert.equal(parser.summary().finalText, 'thinking aloud')
  })

  test('a new top-level assistant message settles lost results; sub-agent lines and the same message do not', () => {
    const parser = createStreamParser('claude-stream-json')
    feed(parser, [
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'task1', name: 'Task', input: {} }] } },
      { type: 'assistant', parent_tool_use_id: 'task1', message: { id: 'sub1', content: [{ type: 'tool_use', id: 'sub-call', name: 'Read', input: {} }] } },
      { type: 'assistant', parent_tool_use_id: 'task1', message: { id: 'sub2', content: [{ type: 'text', text: 'sub agent' }] } },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'same message, another block' }] } },
    ])
    assert.equal(parser.summary().outstanding, 2, 'the Task call and the sub-agent call are still running')
    const settled = feed(parser, [{ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'next turn' }] } }])
    assert.deepEqual(settled.filter((e) => e.type === 'tool_result').map((e) => [e.id, e.lost]), [['task1', true], ['sub-call', true]])
    assert.equal(parser.summary().outstanding, 0)
  })

  test('lines of the dsh-json kind are ignored (a fake agent may print a session line first)', () => {
    const parser = createStreamParser('claude-stream-json')
    const events = feed(parser, [
      { type: 'session', sessionId: 'session-fake', cwd: '/x' },
      { type: 'tool_call', callId: 'c', tool: 'read', input: {} },
      { type: 'result', subtype: 'success', is_error: false, result: 'verdict written', total_cost_usd: 0.07 },
    ])
    assert.deepEqual(events.map((e) => e.type), ['usage', 'final'])
    assert.equal(parser.summary().toolCalls, 0)
    assert.equal(parser.summary().usage.usd, 0.07)
  })
})

describe('text', () => {
  test('stdout is the final text; there are no events and no usage', () => {
    const parser = createStreamParser('text')
    assert.deepEqual(parser.line('first line'), [])
    assert.deepEqual(parser.line('{"type":"tool_call","callId":"x","tool":"read"}'), [])
    assert.deepEqual(parser.line(''), [])
    assert.deepEqual(parser.line('last'), [])
    assert.deepEqual(parser.end(), [])
    const summary = parser.summary()
    assert.equal(summary.finalText, 'first line\n{"type":"tool_call","callId":"x","tool":"read"}\n\nlast')
    assert.equal(summary.completed, true, 'only the exit status decides for text')
    assert.equal(summary.toolCalls, 0)
    assert.deepEqual(summary.usage, {})
  })

  test('an unknown format is a caller bug', () => {
    assert.throws(() => createStreamParser('codex-json'), TypeError)
  })
})

describe('classifyEnd (section 3)', () => {
  const exited = (exitCode, extra = {}) => ({ spawned: true, killed: false, aborted: false, exitCode, signal: null, ...extra })
  test('normal needs exit 0 and a stream that says completed', () => {
    assert.equal(classifyEnd(exited(0), { completed: true }), 'normal')
    assert.equal(classifyEnd(exited(0), { completed: false }), 'abnormal', 'exit 0 alone is not enough')
    assert.equal(classifyEnd(exited(1), { completed: true }), 'abnormal')
    assert.equal(classifyEnd(exited(null, { signal: 'SIGKILL' }), { completed: true }), 'abnormal')
    assert.equal(classifyEnd({ spawned: false, killed: false, exitCode: null, signal: null }, { completed: false }), 'abnormal')
  })
  test('a run the supervisor killed is never normal', () => {
    assert.equal(classifyEnd(exited(0, { killed: true }), { completed: true }), 'killed')
    assert.equal(classifyEnd(exited(0, { aborted: true }), { completed: true }), 'killed')
    assert.equal(classifyEnd(exited(null, { killed: true, signal: 'SIGTERM' }), { completed: false }), 'killed')
  })
})

// -------------------------------------------------------------------------------------------------
// Real processes
// -------------------------------------------------------------------------------------------------

const AGENT_PREAMBLE = `
import fs from 'node:fs'
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const stdin = await new Promise((res) => { let s = ''; process.stdin.on('data', (d) => { s += d }); process.stdin.on('end', () => res(s)); if (process.stdin.isTTY) res('') })
const final = (kind, text = '') => emit({ type: 'final', sessionId: 's', reason: kind === null ? null : { kind }, text })
`

/** Write a scripted agent and return its path. */
function agentScript(dir, name, body) {
  const file = join(dir, `${name}.mjs`)
  writeFileSync(file, `${AGENT_PREAMBLE}\n${body}\n`)
  return file
}

/** A context whose runner `a` is a command runner executing `body` in the given stream format. */
function agentCtx(body, { format = 'dsh-json', runner = {}, config = {}, env } = {}) {
  const made = makeCtx({ config, env })
  const script = agentScript(made.root, 'agent', body)
  const again = createContext({
    repo: made.ctx.repo,
    stateDir: made.ctx.stateDir,
    config: { ...initConfig(), worktreeRoot: made.ctx.workRoot, ...config, runners: { a: { preset: 'command', format, argv: [NODE, script], ...runner } } },
    env: env ?? cleanEnv(),
    clock: createManualClock(),
    log: () => {},
  })
  return { ...made, ctx: again, script }
}

/** Start runner `a` as a worker and wait for its result. */
async function run(made, options = {}) {
  const io = createIo(made.ctx, { role: 'worker', taskId: 'T0001', attempt: 1 })
  const handle = startRunner(made.ctx, { runner: 'a', role: 'worker', cwd: made.cwd, io, prompt: 'the brief\n', taskId: 'T0001', attempt: 1, ...options })
  return { io, handle, result: await handle.done }
}

describe('startRunner', () => {
  test('a dsh-json run that exits 0 after a completed final event ended normally, with the section 3 result shape', async () => {
    const made = agentCtx(`
fs.writeFileSync('seen.json', JSON.stringify({ stdin, cwd: process.cwd(), env: process.env }))
emit({ type: 'session', sessionId: 's', cwd: process.cwd() })
emit({ type: 'tool_call', callId: 'c1', tool: 'read', input: { file_path: 'a' } })
emit({ type: 'tool_result', callId: 'c1', status: 'completed', result: 'ok' })
emit({ type: 'tool_call', callId: 'c2', tool: 'bash', input: { command: 'x' } })
emit({ type: 'tool_result', callId: 'c2', status: 'error', result: 'Error: nope', error: { name: 'E', code: 'C', reason: 'nope' } })
emit({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 7, outputTokens: 3 } })
process.stderr.write('a note on stderr\\n')
final('completed', 'all done')
`)
    const events = []
    const chunks = []
    const children = []
    made.ctx.lock = { addChild: (pgid) => children.push(['add', pgid]), removeChild: (pgid) => children.push(['remove', pgid]), confirm: () => true }
    const stdoutFile = join(made.root, 'evidence', 'worker.out')
    const stderrFile = join(made.root, 'evidence', 'worker.err')
    const { io, handle, result } = await run(made, { stdoutFile, stderrFile, onEvent: (e) => events.push(e), onOutput: (stream, bytes) => chunks.push([stream, bytes]) })

    assert.deepEqual(
      { ended: result.ended, killReason: result.killReason, exitCode: result.exitCode, signal: result.signal, finalText: result.finalText, toolCalls: result.toolCalls, toolErrors: result.toolErrors, usage: result.usage },
      { ended: 'normal', killReason: null, exitCode: 0, signal: null, finalText: 'all done', toolCalls: 2, toolErrors: 1, usage: { tokens: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, total: 10 } } },
    )
    assert.ok(Number.isInteger(result.ms) && result.ms >= 0)
    for (const key of ['ended', 'killReason', 'exitCode', 'signal', 'finalText', 'toolCalls', 'toolErrors', 'usage', 'ms']) assert.ok(key in result, key)
    assert.equal(result.started, true)
    assert.equal(result.fault, null)
    assert.equal(result.runner, 'a')
    assert.equal(result.format, 'dsh-json')
    assert.equal(result.sawFinal, true)
    assert.equal(result.finalReason, 'completed')
    assert.match(result.stderrTail, /a note on stderr/)

    assert.deepEqual(events.map((e) => e.type), ['tool_call', 'tool_result', 'tool_call', 'tool_result', 'usage', 'final'])
    assert.ok(chunks.some(([stream]) => stream === 'stdout') && chunks.some(([stream]) => stream === 'stderr'), 'onOutput sees both streams')
    assert.match(readFileSync(stdoutFile, 'utf8'), /"type":"final"/)
    assert.equal(readFileSync(stderrFile, 'utf8'), 'a note on stderr\n')

    assert.equal(handle.pgid, result.pgid)
    assert.deepEqual(children, [['add', result.pgid], ['remove', result.pgid]], 'the process group is recorded in the lock while it runs')

    const seen = JSON.parse(readFileSync(join(made.cwd, 'seen.json'), 'utf8'))
    assert.equal(seen.stdin, 'the brief\n', 'the prompt is on stdin')
    assert.equal(seen.cwd, made.cwd, 'the process runs in the working directory')
    assert.deepEqual(ratchetVars(seen.env), {
      RATCHET_ROLE: 'worker', RATCHET_TASK_ID: 'T0001', RATCHET_ATTEMPT: '1',
      RATCHET_OUT_DIR: io.outDir, RATCHET_TASK_FILE: io.taskFile, RATCHET_REPORT_FILE: io.reportFile, RATCHET_INBOX: io.inbox,
    })
  })

  test('dsh-json: exit 0 alone is not enough', async () => {
    const noFinal = await run(agentCtx("emit({ type: 'text', text: 'I think I am done' })"))
    assert.equal(noFinal.result.exitCode, 0)
    assert.equal(noFinal.result.ended, 'abnormal', 'no final event')
    assert.equal(noFinal.result.finalText, 'I think I am done')

    const notCompleted = await run(agentCtx("final('max-tokens', 'cut off')"))
    assert.equal(notCompleted.result.exitCode, 0)
    assert.equal(notCompleted.result.ended, 'abnormal', 'the final event does not say completed')
    assert.equal(notCompleted.result.finalReason, 'max-tokens')

    const nullReason = await run(agentCtx("final(null, '')"))
    assert.equal(nullReason.result.ended, 'abnormal')
  })

  test('dsh-json: a completed final event with a non-zero exit is abnormal', async () => {
    const { result } = await run(agentCtx("final('completed', 'done')\nprocess.exitCode = 1"))
    assert.equal(result.exitCode, 1)
    assert.equal(result.ended, 'abnormal')
    assert.equal(result.fault, null)
  })

  test('dsh-json: an error end is abnormal and keeps its reason and error lines', async () => {
    const { result } = await run(agentCtx("emit({ type: 'error', message: 'MISSING_CREDENTIAL: no key' })\nfinal('error', '')\nprocess.exitCode = 1"))
    assert.equal(result.ended, 'abnormal')
    assert.equal(result.finalReason, 'error')
    assert.deepEqual(result.errors, ['MISSING_CREDENTIAL: no key'])
    assert.equal(result.toolCalls, 0)
  })

  test('a run the supervisor killed is never normal, even when it then exits 0 with a completed final event', async () => {
    const made = agentCtx(`
process.on('SIGTERM', () => {
  process.stdout.write(JSON.stringify({ type: 'final', sessionId: 's', reason: { kind: 'completed' }, text: 'finished anyway' }) + '\\n', () => process.exit(0))
})
emit({ type: 'text', text: 'working' })
await sleep(60000)
`, { config: { monitor: { killGraceSeconds: 5 } } })
    const io = createIo(made.ctx, { role: 'worker', taskId: 'T0001', attempt: 1 })
    let handle = null
    handle = startRunner(made.ctx, {
      runner: 'a', role: 'worker', cwd: made.cwd, io, prompt: 'p', taskId: 'T0001', attempt: 1,
      onEvent: (event) => {
        if (event.type === 'text') assert.equal(handle.kill('loop'), true)
      },
    })
    const result = await handle.done
    assert.equal(result.exitCode, 0, 'like DSH, the fake exits 0 on SIGTERM')
    assert.equal(result.sawFinal, true)
    assert.equal(result.ended, 'killed')
    assert.equal(result.killReason, 'loop')
    assert.equal(handle.kill('again'), false, 'nothing left to kill')
  })

  test('timeoutSec kills with reason timeout, and an abort signal with reason aborted', async () => {
    const timed = await run(agentCtx("emit({ type: 'text', text: 'slow' })\nawait sleep(60000)"), { timeoutSec: 0.3 })
    assert.equal(timed.result.ended, 'killed')
    assert.equal(timed.result.killReason, 'timeout')

    const controller = new AbortController()
    const aborted = await run(agentCtx("emit({ type: 'text', text: 'slow' })\nawait sleep(60000)"), {
      signal: controller.signal,
      onEvent: () => controller.abort(),
    })
    assert.equal(aborted.result.ended, 'killed')
    assert.equal(aborted.result.killReason, 'aborted')

    const before = new AbortController()
    before.abort()
    const never = await run(agentCtx("fs.writeFileSync('ran', '1')\nfinal('completed')"), { signal: before.signal })
    assert.equal(never.result.ended, 'killed')
    assert.equal(never.result.killReason, 'aborted')
    assert.equal(never.result.started, false)
    assert.equal(never.result.fault, null, 'an aborted start is not a runner fault')
  })

  test('a runner that cannot start is abnormal with fault "spawn"', async () => {
    const { ctx, cwd } = makeCtx({ runners: { a: { preset: 'command', format: 'dsh-json', argv: ['/nonexistent-ratchet-test/no-such-agent'] } } })
    const io = createIo(ctx, { role: 'worker', taskId: 'T0001', attempt: 1 })
    const handle = startRunner(ctx, { runner: 'a', role: 'worker', cwd, io, prompt: 'p', taskId: 'T0001', attempt: 1 })
    assert.equal(handle.pgid, null)
    const result = await handle.done
    assert.equal(result.ended, 'abnormal')
    assert.equal(result.started, false)
    assert.equal(result.fault, 'spawn')
    assert.match(result.faultDetail, /ENOENT|not found/)
    assert.equal(result.exitCode, null)
    assert.equal(result.toolCalls, 0)
    assert.equal(result.finalText, '')
    assert.deepEqual(result.usage, {})
  })

  test('a missing working directory is a spawn fault that says so', async () => {
    const made = agentCtx("final('completed')")
    const io = createIo(made.ctx, { role: 'worker', taskId: 'T0001', attempt: 1 })
    const result = await startRunner(made.ctx, { runner: 'a', role: 'worker', cwd: join(made.root, 'gone'), io, prompt: 'p', taskId: 'T0001', attempt: 1 }).done
    assert.equal(result.fault, 'spawn')
    assert.match(result.faultDetail, /working directory not found/)
  })

  test('text: stdout is the final text and exit 0 is a normal end', async () => {
    const ok = await run(agentCtx("process.stdout.write('line one\\nline two\\n')", { format: 'text' }))
    assert.equal(ok.result.ended, 'normal')
    assert.equal(ok.result.finalText, 'line one\nline two')
    assert.equal(ok.result.toolCalls, 0)
    assert.deepEqual(ok.result.usage, {})

    const failed = await run(agentCtx("process.stdout.write('partial')\nprocess.exitCode = 3", { format: 'text' }))
    assert.equal(failed.result.ended, 'abnormal')
    assert.equal(failed.result.exitCode, 3)
    assert.equal(failed.result.finalText, 'partial')
  })

  test('claude-stream-json: normal needs exit 0 and a result line with is_error false; the cost is read from it', async () => {
    const ok = await run(agentCtx(`
emit({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } })
emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'Exit code 1' }] } })
emit({ type: 'result', subtype: 'success', is_error: false, result: 'verdict written', total_cost_usd: 0.07 })
`, { format: 'claude-stream-json' }))
    assert.equal(ok.result.ended, 'normal')
    assert.equal(ok.result.finalText, 'verdict written')
    assert.equal(ok.result.usage.usd, 0.07)
    assert.equal(ok.result.toolCalls, 1)
    assert.equal(ok.result.toolErrors, 1)

    const authFailed = await run(agentCtx("emit({ type: 'result', subtype: 'success', is_error: true, result: 'Failed to authenticate' })", { format: 'claude-stream-json' }))
    assert.equal(authFailed.result.exitCode, 0)
    assert.equal(authFailed.result.ended, 'abnormal')

    const noResult = await run(agentCtx("emit({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'hi' }] } })", { format: 'claude-stream-json' }))
    assert.equal(noResult.result.ended, 'abnormal')

    const failedExit = await run(agentCtx("emit({ type: 'result', subtype: 'success', is_error: false, result: 'x' })\nprocess.exitCode = 1", { format: 'claude-stream-json' }))
    assert.equal(failedExit.result.ended, 'abnormal')
  })

  test('command preset: the prompt file is written when argv names it, and the tokens reach the process', async () => {
    const made = makeCtx()
    const script = agentScript(made.root, 'tokens', `
const [promptFile, outDir, cwd] = process.argv.slice(2)
fs.writeFileSync(outDir + '/seen.json', JSON.stringify({ prompt: fs.readFileSync(promptFile, 'utf8'), stdin, cwd, here: process.cwd() }))
process.stdout.write('ok')
`)
    const ctx = createContext({
      repo: made.ctx.repo,
      stateDir: made.ctx.stateDir,
      config: { ...initConfig(), worktreeRoot: made.ctx.workRoot, runners: { a: { preset: 'command', format: 'text', stdin: 'none', argv: [NODE, script, '{promptFile}', '{outDir}', '{cwd}'] } } },
      env: cleanEnv(),
      clock: createManualClock(),
      log: () => {},
    })
    const io = createIo(ctx, { role: 'planner' })
    const result = await startRunner(ctx, { runner: 'a', role: 'planner', cwd: made.cwd, io, prompt: 'plan the work\n' }).done
    assert.equal(result.ended, 'normal')
    const seen = JSON.parse(readFileSync(join(io.outDir, 'seen.json'), 'utf8'))
    assert.deepEqual(seen, { prompt: 'plan the work\n', stdin: '', cwd: made.cwd, here: made.cwd })
    assert.equal(readFileSync(io.promptFile, 'utf8'), 'plan the work\n')
  })

  test('a lost supervisor lock at the spawn kills the process and rejects', async () => {
    const made = agentCtx("fs.writeFileSync('started', String(process.pid))\nawait sleep(60000)")
    made.ctx.lock = {
      addChild: () => {
        throw new RatchetError('E_LOCK_LOST', 'the supervisor lock is lost')
      },
      removeChild: () => {},
      confirm: () => true,
    }
    const io = createIo(made.ctx, { role: 'worker', taskId: 'T0001', attempt: 1 })
    const handle = startRunner(made.ctx, { runner: 'a', role: 'worker', cwd: made.cwd, io, prompt: 'p', taskId: 'T0001', attempt: 1 })
    await assert.rejects(handle.done, (error) => error.code === 'E_LOCK_LOST')
  })
})

describe('startRunner with the dsh preset', () => {
  /** An executable that stands in for the dsh binary and runs `body` under node with the dsh arguments. */
  function fakeDsh(root, body) {
    const script = agentScript(root, 'fake dsh', body)
    const bin = join(root, 'fake bin', 'dsh')
    mkdirSync(dirname(bin), { recursive: true })
    writeFileSync(bin, `#!/bin/sh\nexec '${NODE}' '${script}' "$@"\n`)
    chmodSync(bin, 0o755)
    return bin
  }

  function dshCtx(body, runner = {}) {
    const made = makeCtx()
    const bin = fakeDsh(made.root, body)
    const ctx = createContext({
      repo: made.ctx.repo,
      stateDir: made.ctx.stateDir,
      config: { ...initConfig(), worktreeRoot: made.ctx.workRoot, monitor: { killGraceSeconds: 1 }, runners: { local: { preset: 'dsh', profile: 'headless', dshBin: bin, ...runner } } },
      env: cleanEnv(),
      clock: createManualClock(),
      log: () => {},
    })
    return { ...made, ctx }
  }

  async function runDsh(made, prompt = 'the brief') {
    const io = createIo(made.ctx, { role: 'worker', taskId: 'T0001', attempt: 1 })
    const result = await startRunner(made.ctx, { runner: 'local', role: 'worker', cwd: made.cwd, io, prompt, taskId: 'T0001', attempt: 1 }).done
    return { io, result }
  }

  test('the binary gets the documented argv, the brief on stdin and DSH_TELEMETRY_DISABLED=1', async () => {
    const made = dshCtx(`
fs.writeFileSync('seen.json', JSON.stringify({ argv: process.argv.slice(2), stdin, telemetry: process.env.DSH_TELEMETRY_DISABLED }))
emit({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 7500, outputTokens: 40, totalTokens: 7540 } })
final('completed', 'done')
`, { patches: ['/abs/worker patch.yml'] })
    const { io, result } = await runDsh(made, 'fix the bug')
    assert.equal(result.ended, 'normal')
    assert.equal(result.preset, 'dsh')
    assert.deepEqual(result.usage, { tokens: { input: 7500, output: 40, cacheRead: 0, cacheWrite: 0, total: 7540 } })
    const seen = JSON.parse(readFileSync(join(made.cwd, 'seen.json'), 'utf8'))
    assert.deepEqual(seen.argv, ['--profile', 'headless', '--patch', '/abs/worker patch.yml', '--json', '--permission-mode', 'workspace-write', '--approval-policy', 'never', '--add-dir', io.dir, '-'])
    assert.equal(seen.stdin, 'fix the bug')
    assert.equal(seen.telemetry, '1')
  })

  for (const phrase of CLEAN_START_PHRASES) {
    test(`requireCleanStart: a stderr line with "${phrase}" kills the run and is a runner fault`, async () => {
      const made = dshCtx(`
process.stderr.write('node_main.cc: Node.js environment variables are disabled\\n')
process.stderr.write('dsh: warning: 1 entry ${phrase} (ratchet-gate)\\n')
emit({ type: 'tool_call', callId: 'c1', tool: 'write', input: {} })
await sleep(60000)
final('completed', 'never reached')
`)
      const { result } = await runDsh(made)
      assert.equal(result.fault, 'unclean-start')
      assert.ok(result.faultDetail.includes(phrase), result.faultDetail)
      assert.equal(result.ended, 'abnormal', 'never a normal end, and not a monitor kill')
      assert.equal(result.killReason, null)
      assert.ok(result.ms < 20000, 'the run was killed, not waited for')
    })
  }

  test('requireCleanStart: the fault stands when the process ends by itself, even with exit 0 and a completed final event', async () => {
    const made = dshCtx(`
process.stderr.write('dsh: warning: 1 entry did not activate\\n')
final('completed', 'ran unguarded')
`)
    const { result } = await runDsh(made)
    assert.equal(result.fault, 'unclean-start')
    assert.equal(result.ended, 'abnormal')
    assert.equal(result.killReason, null)
  })

  test('requireCleanStart false: the same stderr line is only output', async () => {
    const made = dshCtx(`
process.stderr.write('dsh: warning: 1 entry did not activate\\n')
final('completed', 'done')
`, { requireCleanStart: false })
    const { result } = await runDsh(made)
    assert.equal(result.fault, null)
    assert.equal(result.ended, 'normal')
  })

  test('a startup failure (exit 1, no final event) is abnormal with no tool calls', async () => {
    const made = dshCtx(`
process.stderr.write('dsh: MISSING_CREDENTIAL: no key\\n')
process.exitCode = 1
`)
    const { result } = await runDsh(made)
    assert.equal(result.ended, 'abnormal')
    assert.equal(result.toolCalls, 0)
    assert.equal(result.sawFinal, false)
    assert.match(result.stderrTail, /MISSING_CREDENTIAL/)
  })
})
