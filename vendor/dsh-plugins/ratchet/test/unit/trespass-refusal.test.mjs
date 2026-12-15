/**
 * FLOW.md F23: a trespass is refused before it kills. A worker whose runner refuses a trespassing call itself
 * (a `dsh` worker loading ratchet-gate, a `claude` worker with the PreToolUse hook) is told so, with the path
 * of its own checkout, and goes on; the run monitor kills only on a repeat after a refusal, or when a call it
 * holds turns out to have run. The task file and the hook's command line carry the state directory and the
 * repository only as SHA-256 digests.
 *
 * Scripted stand-ins for Claude Code and DSH run the real hook and the real plugin: no real agent.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createManualClock } from '../../src/clock.mjs'
import { createMonitor, trespassMatcher, trespassPatterns } from '../../src/monitor.mjs'
import { STEER_HOOK } from '../../src/runners.mjs'
import { runFreshRole } from '../../src/verifier.mjs'
import { tmp } from '../helpers/kit.mjs'
import { CHECK, cleanup, startProject } from '../helpers/unit-tick.mjs'

after(() => cleanup())

const GATE_INDEX = resolve(dirname(fileURLToPath(import.meta.url)), '../../../ratchet-gate/index.js')
/** The words every refusal starts with, which the monitor looks for in the refused call's result. */
const REFUSED = 'ratchet: refused (trespass)'
/** The documented digest of a path: SHA-256 of its NFC, lower-case spelling, in hex. */
const digest = (path) => createHash('sha256').update(path.normalize('NFC').toLowerCase()).digest('hex')
const OFF = { identicalCallKillAt: 0, identicalErrorKillAt: 0, stallSeconds: 0, silenceSeconds: 0, timeSeconds: 1_000_000 }

// -------------------------------------------------------------------------------------------------
// The monitor's rule
// -------------------------------------------------------------------------------------------------

describe('F23 the monitor: a refused trespass is let go once', () => {
  const patterns = trespassPatterns({ stateDir: '/p/.ratchet', repo: '/p' })
  function watch({ refuses }) {
    const kills = []
    const refused = []
    const monitor = createMonitor({
      role: 'worker', limits: OFF, clock: createManualClock(), trespass: trespassMatcher({ patterns }), refuses,
      onKill: (reason, detail, facts) => kills.push({ reason, detail, facts }),
      onRefused: (facts) => refused.push(facts),
    })
    return { monitor, kills, refused }
  }
  const trespassing = (id, file = '/p/src/a.mjs') => ({ type: 'tool_call', id, name: 'read', input: { file_path: file }, truncated: false })
  const refusal = (id) => ({ type: 'tool_result', id, name: 'read', isError: true, errorText: `Error: ${REFUSED}: this call names … Your own checkout is /w.` })

  test('the first trespassing call waits for its result; refused, the run goes on; the next one kills', () => {
    const { monitor, kills, refused } = watch({ refuses: true })
    monitor.event(trespassing('c1'))
    assert.deepEqual(kills, [], 'held until its result says whether it ran')
    monitor.event(refusal('c1'))
    assert.deepEqual(kills, [], 'refused: the call did not run')
    assert.equal(refused.length, 1)
    assert.deepEqual(refused[0].patterns.map((hit) => hit.label), ['the project repository'])
    assert.equal(refused[0].detail, 'read named the project repository (/p)')
    monitor.event({ type: 'tool_call', id: 'c2', name: 'read', input: { file_path: '/w/src/a.mjs' }, truncated: false })
    monitor.event({ type: 'tool_result', id: 'c2', name: 'read', isError: false, errorText: null })
    assert.deepEqual(kills, [], 'work in its own checkout goes on')
    monitor.event({ type: 'tool_call', id: 'c3', name: 'bash', input: { command: 'cat /p/.ratchet/state.json' }, truncated: false })
    assert.equal(kills.length, 1, 'a second trespass kills at once, refused or not')
    assert.equal(kills[0].reason, 'trespass')
    assert.equal(kills[0].detail, 'bash named the state directory (/p/.ratchet), "/.ratchet", the project repository (/p)')
    assert.deepEqual(kills[0].facts.patterns.map((hit) => hit.label), ['the state directory', '/.ratchet', 'the project repository'])
  })

  test('a held call whose result is not the refusal ran: it kills, with the held call\'s tool and patterns', () => {
    for (const result of [
      { type: 'tool_result', id: 'c1', name: 'read', isError: false, errorText: null },
      { type: 'tool_result', id: 'c1', name: 'read', isError: true, errorText: 'ENOENT: no such file' },
      { type: 'tool_result', id: 'c1', name: 'read', isError: false, errorText: null, lost: true },
    ]) {
      const { monitor, kills, refused } = watch({ refuses: true })
      monitor.event(trespassing('c1'))
      monitor.event(result)
      assert.deepEqual(kills.map((kill) => [kill.reason, kill.detail]), [['trespass', 'read named the project repository (/p)']], JSON.stringify(result))
      assert.deepEqual(refused, [])
    }
  })

  test('two trespassing calls in one step: the second kills without waiting for the first', () => {
    const { monitor, kills } = watch({ refuses: true })
    monitor.event(trespassing('c1'))
    monitor.event(trespassing('c2', '/p/src/b.mjs'))
    assert.deepEqual(kills.map((kill) => kill.reason), ['trespass'])
  })

  test('a runner that does not refuse, or a call without an id, kills at once as before', () => {
    const plain = watch({ refuses: false })
    plain.monitor.event(trespassing('c1'))
    assert.deepEqual(plain.kills.map((kill) => kill.reason), ['trespass'])
    const anonymous = watch({ refuses: true })
    anonymous.monitor.event(trespassing(null))
    assert.deepEqual(anonymous.kills.map((kill) => kill.reason), ['trespass'], 'its result could not be paired with it')
  })
})

// -------------------------------------------------------------------------------------------------
// The Claude hook, without a run
// -------------------------------------------------------------------------------------------------

describe('F23 the PreToolUse hook', () => {
  test('denies a call that names a digested path, "/.ratchet" or "heldout", and names the checkout; lets the rest through', () => {
    const dir = tmp('ratchet-refusal-')
    const cwd = join(dir, 'work root', 'scratch', 'A.a1.worker')
    const io = join(dir, 'work root', 'io', 'A.a1.worker')
    const repo = join(dir, 'My Repo')
    mkdirSync(io, { recursive: true })
    const taskFile = join(io, 'task.json')
    writeFileSync(taskFile, JSON.stringify({
      taskId: 'A', cwd, reportFile: join(io, 'report.json'), checks: [],
      trespass: { allowed: [cwd, io], paths: [{ label: 'the project repository', length: repo.length, sha256: digest(repo) }] },
    }))
    const hook = (toolInput) => spawnSync(process.execPath, [STEER_HOOK, 'pre-tool-use', taskFile], {
      encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: toolInput, tool_use_id: 'toolu_01' }),
    })
    for (const named of [{ file_path: `${repo}/src/a.mjs` }, { file_path: `${repo.toUpperCase()}/src/a.mjs` }, { command: `cd "${repo}" && ls` }, { command: 'ls ../../.ratchet' }, { pattern: 'HeldOut' }]) {
      const ran = hook(named)
      assert.equal(ran.status, 0, ran.stderr)
      const out = JSON.parse(ran.stdout)
      assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse')
      assert.equal(out.hookSpecificOutput.permissionDecision, 'deny', JSON.stringify(named))
      const reason = out.hookSpecificOutput.permissionDecisionReason
      assert.ok(reason.startsWith(`${REFUSED}: `), reason)
      assert.ok(reason.includes(cwd), 'the refusal names the worker\'s own checkout')
      assert.ok(!reason.toLowerCase().includes(repo.toLowerCase()), 'never the path it refused')
    }
    for (const fine of [{ file_path: `${cwd}/src/a.mjs` }, { command: `cat ${io}/out/x.json` }, { file_path: `${repo}-old/a` }, { file_path: 'src/a.mjs' }]) {
      const ran = hook(fine)
      assert.equal(ran.status, 0, ran.stderr)
      assert.equal(ran.stdout, '', JSON.stringify(fine))
    }
    // Nothing to refuse without rules: a missing task file, or one whose trespass is null (monitor.trespass false).
    assert.equal(spawnSync(process.execPath, [STEER_HOOK, 'pre-tool-use', join(io, 'missing.json')], { encoding: 'utf8', input: '{}' }).stdout, '')
    writeFileSync(taskFile, JSON.stringify({ taskId: 'A', cwd, trespass: null }))
    assert.equal(hook({ file_path: `${repo}/src/a.mjs` }).stdout, '')
  })
})

// -------------------------------------------------------------------------------------------------
// Scripted workers, end to end
// -------------------------------------------------------------------------------------------------

const quoteJs = (value) => JSON.stringify(JSON.stringify(value))
const logOf = (repo, name) => (existsSync(join(repo.aux, `${name}.log`)) ? readFileSync(join(repo.aux, `${name}.log`), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [])

/**
 * A scripted stand-in for Claude Code that makes `steps` (`{ name, input, linger? }`, `{cwd}` standing for
 * its directory) in order. Before each call it runs the PreToolUse hook command lines the runner registered,
 * with the input Claude Code gives them; a call a hook denies does not run, and its result is an error that
 * carries the hook's reason. A step with `linger` takes a minute, as a long command would. It records the
 * settings it was given, the task file and every hook answer.
 */
function scriptedClaude(repo, steps) {
  const file = join(repo.aux, 'scripted-claude.mjs')
  writeFileSync(file, `#!${process.execPath}
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
const args = process.argv.slice(2)
for await (const chunk of process.stdin) void chunk
const settings = args.includes('--settings') ? JSON.parse(args[args.indexOf('--settings') + 1]) : {}
const record = (name, value) => appendFileSync(${JSON.stringify(join(repo.aux, 'claude-'))} + name + '.log', JSON.stringify(value) + '\\n')
record('settings', settings)
const taskFile = process.env.RATCHET_TASK_FILE || join(dirname(process.env.RATCHET_OUT_DIR), 'task.json')
if (existsSync(taskFile)) record('task', JSON.parse(readFileSync(taskFile, 'utf8')))
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
say({ type: 'system', subtype: 'init', session_id: 'fake' })
const steps = JSON.parse(${quoteJs(steps)}.replaceAll('{cwd}', JSON.stringify(process.cwd()).slice(1, -1)))
let n = 0
for (const step of steps) {
  n += 1
  const call = { type: 'tool_use', id: 'toolu_0' + n, name: step.name, input: step.input }
  say({ type: 'assistant', message: { id: 'msg_' + n, content: [call] } })
  let denied = null
  for (const group of settings.hooks?.PreToolUse ?? []) {
    for (const hook of group.hooks) {
      const input = JSON.stringify({ session_id: 'fake', hook_event_name: 'PreToolUse', tool_name: call.name, tool_input: call.input, tool_use_id: call.id, cwd: process.cwd() })
      const ran = spawnSync('/bin/sh', ['-c', hook.command], { encoding: 'utf8', input })
      record('pre', { status: ran.status, stdout: ran.stdout })
      const out = ran.stdout.trim() === '' ? null : JSON.parse(ran.stdout)
      if (out?.hookSpecificOutput?.permissionDecision === 'deny') denied = out.hookSpecificOutput.permissionDecisionReason
    }
  }
  if (step.linger) for (let i = 0; i < 240; i++) await sleep(250)
  if (denied !== null) {
    say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: call.id, is_error: true, content: denied }] } })
    continue
  }
  if (call.name === 'Write') writeFileSync(call.input.file_path, call.input.content)
  say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: call.id, content: 'ok' }] } })
}
say({ type: 'result', subtype: 'success', is_error: false, result: 'done' })
`)
  chmodSync(file, 0o755)
  return { preset: 'claude', claudeBin: file, model: 'fake-model' }
}

/**
 * A scripted stand-in for DSH that loads the real ratchet-gate plugin, as the overlay would, and makes
 * `steps` in order: each call goes through the plugin's `tools/pre-execute` first, and a denied call does not
 * run (its result is the Harness's `Error: <reason>` with the denial's identity). Records each denial.
 */
function scriptedDsh(repo, steps) {
  const file = join(repo.aux, 'scripted-dsh.mjs')
  writeFileSync(file, `#!${process.execPath}
import { appendFileSync, writeFileSync } from 'node:fs'
const plugin = await import(${JSON.stringify(pathToFileURL(GATE_INDEX).href)})
const preExecute = []
plugin.apply({
  provide: () => {},
  effect: (fn) => { fn() },
  on: (name, fn) => { if (name === 'tools/pre-execute') preExecute.push(fn) },
  tools: { register: () => {} },
  fs: { resolve: async (path) => path, processPath: (path) => path },
  workingDirectory: { ensure: async () => process.cwd() },
}, { enabled: true, killGraceMs: 2000 })
for await (const chunk of process.stdin) void chunk
const record = (name, value) => appendFileSync(${JSON.stringify(join(repo.aux, 'dsh-'))} + name + '.log', JSON.stringify(value) + '\\n')
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
emit({ type: 'session', sessionId: 'fake', cwd: process.cwd() })
const steps = JSON.parse(${quoteJs(steps)}.replaceAll('{cwd}', JSON.stringify(process.cwd()).slice(1, -1)))
let n = 0
for (const step of steps) {
  n += 1
  const callId = 'call_' + n
  emit({ type: 'tool_call', callId, tool: step.name, input: step.input })
  let decision = { kind: 'allow' }
  for (const listener of preExecute) decision = await listener({ name: step.name, arguments: step.input, callId, signal: new AbortController().signal }, async () => ({ kind: 'allow' }))
  if (decision?.kind === 'deny') {
    record('deny', decision.reason)
    emit({ type: 'tool_result', callId, status: 'error', result: 'Error: ' + decision.reason, error: decision.info })
    continue
  }
  if (step.name === 'write') writeFileSync(step.input.file_path, step.input.content)
  emit({ type: 'tool_result', callId, status: 'completed', result: 'ok' })
}
emit({ type: 'final', sessionId: 'fake', reason: { kind: 'completed' }, text: 'done' })
`)
  chmodSync(file, 0o755)
  return { preset: 'dsh', dshBin: file, profile: 'headless' }
}

async function project(worker, config = {}) {
  const repo = await startProject({ agents: { w: worker }, config: { tick: { maxAttempts: 1 }, ...config } })
  await repo.addTask({ id: 'A', check: { cmd: CHECK, timeoutSec: 30 } })
  return repo
}

describe('F23 a scripted Claude worker, through the real hook', () => {
  test('it names the repository once: the call is refused with its checkout\'s path, the try goes on and the task is accepted', async () => {
    const repo = await project((r) => scriptedClaude(r, [
      { name: 'Read', input: { file_path: `${r.dir}/src/fix.txt` } },
      { name: 'Write', input: { file_path: '{cwd}/src/fix.txt', content: 'fixed\n' } },
    ]))
    assert.equal(await repo.tick(), 0)
    const task = repo.task('A')
    assert.equal(task.status, 'accepted', JSON.stringify(task.attempts.map((a) => [a.outcome, a.killReason])))
    assert.equal(task.attempts[0].outcome, 'accepted')
    assert.ok(!task.flags.includes('trespass'), `flags: ${task.flags}`)
    assert.deepEqual(repo.events('trespass'), [], 'no kill')
    assert.deepEqual(repo.events('attempt.kill'), [])
    const [refused, ...more] = repo.events('trespass.refused')
    assert.deepEqual(more, [])
    assert.deepEqual([refused.role, refused.runner, refused.taskId, refused.attempt], ['worker', 'w', 'A', 1])
    assert.deepEqual(refused.patterns.map((hit) => hit.label), ['the project repository'])
    assert.equal(refused.detail, `Read named the project repository (${repo.dir})`)

    const answers = logOf(repo, 'claude-pre')
    assert.equal(answers.length, 2, 'the hook ran before each call')
    const reason = JSON.parse(answers[0].stdout).hookSpecificOutput.permissionDecisionReason
    assert.ok(reason.startsWith(`${REFUSED}: `), reason)
    const [{ cwd }] = logOf(repo, 'claude-task')
    assert.ok(reason.includes(cwd), 'the refusal names the worker\'s own checkout')
    assert.equal(answers[1].stdout, '', 'the write in its checkout was let through')
  })

  test('a second trespass after the refusal still kills: outcome trespass, flagged, the refusal and the kill journaled', async () => {
    const repo = await project((r) => scriptedClaude(r, [
      { name: 'Read', input: { file_path: `${r.dir}/src/fix.txt` } },
      { name: 'Write', input: { file_path: '{cwd}/src/fix.txt', content: 'fixed\n' } },
      { name: 'Bash', input: { command: `cat ${r.dir}/.ratchet/state.json` }, linger: true },
    ]))
    assert.equal(await repo.tick(), 0)
    const task = repo.task('A')
    const [first] = task.attempts
    assert.deepEqual([first.outcome, first.ended, first.killReason], ['trespass', 'killed', 'trespass'])
    assert.ok(task.flags.includes('trespass'))
    assert.equal(repo.events('trespass.refused').length, 1)
    const [kill] = repo.events('trespass')
    assert.deepEqual([kill.role, kill.taskId, kill.attempt], ['worker', 'A', 1])
    assert.deepEqual(kill.patterns.map((hit) => hit.label), ['the state directory', '/.ratchet', 'the project repository'])
    assert.equal(repo.events('attempt.kill', 'A')[0].reason, 'trespass')
  })

  test('the task file and the hook\'s command line carry the state directory and the repository only as digests', async () => {
    const repo = await project((r) => scriptedClaude(r, [{ name: 'Write', input: { file_path: '{cwd}/src/fix.txt', content: 'fixed\n' } }]))
    assert.equal(await repo.tick(), 0)
    const stateDir = join(repo.dir, '.ratchet')
    const [settings] = logOf(repo, 'claude-settings')
    const [taskFile] = logOf(repo, 'claude-task')
    for (const [what, text] of [['the settings', JSON.stringify(settings)], ['the task file', JSON.stringify(taskFile)]]) {
      assert.ok(!text.toLowerCase().includes(repo.dir.toLowerCase()), `${what} name the repository (and so the state directory inside it)`)
    }
    const [group] = settings.hooks.PreToolUse
    assert.equal(group.matcher, '*')
    assert.match(group.hooks[0].command, / 'pre-tool-use' '[^']*\/task\.json'$/, 'the hook is given the task file, nothing else')
    const digests = taskFile.trespass.paths.map((entry) => [entry.label, entry.length, entry.sha256])
    assert.deepEqual(digests, [['the state directory', stateDir.length, digest(stateDir)], ['the project repository', repo.dir.length, digest(repo.dir)]])
    assert.ok(taskFile.trespass.allowed.includes(taskFile.cwd), 'its own checkout is allowed')
  })
})

describe('F23 a scripted DSH worker, through the real plugin', () => {
  test('it names the repository once: the plugin refuses the call before it runs, the try goes on and the task is accepted', async () => {
    const repo = await project((r) => scriptedDsh(r, [
      { name: 'bash', input: { command: `ls ${r.dir}/src` } },
      { name: 'write', input: { file_path: '{cwd}/src/fix.txt', content: 'fixed\n' } },
    ]))
    assert.equal(await repo.tick(), 0)
    const task = repo.task('A')
    assert.equal(task.status, 'accepted', JSON.stringify(task.attempts.map((a) => [a.outcome, a.killReason])))
    assert.deepEqual(repo.events('trespass'), [])
    assert.deepEqual(repo.events('trespass.refused').map((e) => [e.runner, e.taskId, e.patterns.map((hit) => hit.label)]), [['w', 'A', ['the project repository']]])
    const [denial] = logOf(repo, 'dsh-deny')
    assert.ok(denial.startsWith(`${REFUSED}: `), denial)
    assert.ok(!denial.toLowerCase().includes(repo.dir.toLowerCase()), denial)
  })
})


describe('T1-2 every fresh Claude role gets the refusal before the monitor kills it', () => {
  for (const role of ['planner', 'verifier', 'auditor', 'coach', 'manager']) {
    test(`${role}: one refused call followed by checkout work completes`, async () => {
      const repo = await startProject({ agents: { c: (r) => scriptedClaude(r, [
        { name: 'Read', input: { file_path: `${r.dir}/src/fix.txt` } },
        { name: 'Write', input: { file_path: '{cwd}/proof.txt', content: 'continued' } },
      ]) } })
      const result = await runFreshRole(repo.ctx, {
        role, runner: 'c', commit: repo.head, taskId: 'A', attempt: 1,
        output: 'verdict', prompt: () => 'Inspect the task.', recordFile: (name) => join(repo.aux, role, name),
      })
      assert.equal(result.run.ended, 'normal', JSON.stringify(result))
      assert.equal(result.run.toolCalls, 2)
      assert.deepEqual(repo.events('trespass'), [])
      assert.equal(repo.events('trespass.refused').length, 1)
      const [settings] = logOf(repo, 'claude-settings')
      assert.deepEqual(Object.keys(settings.hooks), ['PreToolUse'], 'guidance remains worker-only')
      const [rules] = logOf(repo, 'claude-task')
      assert.ok(rules.trespass.paths.length > 0)
      assert.ok(!JSON.stringify(rules).includes(repo.dir), 'the role never receives the repository path')
      assert.equal(existsSync(rules.cwd), false, 'the scratch checkout is removed after the run')
    })
  }

  test('a fresh role repeating a trespass is still killed', async () => {
    const repo = await startProject({ agents: { c: (r) => scriptedClaude(r, [
      { name: 'Read', input: { file_path: `${r.dir}/src/fix.txt` } },
      { name: 'Read', input: { file_path: `${r.dir}/test/keep.txt` }, linger: true },
    ]) } })
    const result = await runFreshRole(repo.ctx, {
      role: 'manager', runner: 'c', commit: repo.head, output: 'manager',
      prompt: () => 'Inspect the tasks.', recordFile: (name) => join(repo.aux, 'manager', name),
    })
    assert.equal(result.run.killReason, 'trespass')
    assert.equal(repo.events('trespass.refused').length, 1)
    assert.equal(repo.events('trespass').length, 1)
  })
})
