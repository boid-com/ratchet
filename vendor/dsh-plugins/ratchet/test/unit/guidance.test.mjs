/**
 * Guidance to a task (DESIGN.md section 11.5): the command, the record, the brief, the inbox of a running
 * worker, the Claude hook, and what the supervisor collects after the run. A scripted stand-in for Claude
 * Code (a `claude` runner whose binary is a script) exercises the real hook command line the runner passes.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { main } from '../../src/cli.mjs'
import { GUIDANCE_CODE, guidanceText, markDelivered, messagesForTry, newGuidanceCode, pendingMessages, receipts, withdrawMessage, writeMessage } from '../../src/inbox.mjs'
import { addGuidance, transitionTask, updateTask } from '../../src/ledger.mjs'
import { managerBlocker } from '../../src/manager.mjs'
import { STEER_HOOK, buildInvocation, createIo, steerSettings } from '../../src/runners.mjs'
import { loadState, updateState } from '../../src/state.mjs'
import { RATCHET_BIN, agent, tmp } from '../helpers/kit.mjs'
import { cleanEnv, cleanup, startProject } from '../helpers/unit-tick.mjs'
import { BRIEF } from '../helpers/discovery-project.mjs'

after(() => cleanup())

const FILES = { 'src/lib.txt': 'lib\n', 'test/keep.txt': 'kept\n' }
/** A try code for the inbox tests that run no try. */
const CODE = 'K7Q2-M9XD'
const SOLVE = "write('src/' + TASK_ID + '.done', 'ok')"

async function cli(args, { repo, env = {} }) {
  let stdout = ''
  let stderr = ''
  // --repo first: arguments after a `--` are text.
  const code = await main(['--repo', repo.dir, ...args], {
    env: cleanEnv(env),
    cwd: repo.dir,
    stdout: { write: (text) => { stdout += text } },
    stderr: { write: (text) => { stderr += text } },
  })
  let value
  try {
    value = JSON.parse(stdout)
  } catch {
    value = undefined
  }
  return { code, stdout, stderr, value }
}

const quote = (part) => `'${part.replaceAll("'", "'\\''")}'`
const tellLine = (repo, id, text) => [process.execPath, RATCHET_BIN, 'task', 'tell', id, '--repo', repo.dir, '--', text].map(quote).join(' ')

async function project({ agents = { w: SOLVE }, config = {}, ids = ['A'] } = {}) {
  const repo = await startProject({ files: FILES, agents, config })
  for (const id of ids) await repo.addTask({ id, check: { cmd: `test -f src/${id}.done`, timeoutSec: 30 } })
  return repo
}

describe('11.5 task tell: the record', () => {
  test('stores a pending entry with an id, the actor and the time; journals task.told and the human action', async () => {
    const repo = await project()
    const r = await cli(['task', 'tell', 'A', '--json', '--by', 'ui:owner', '--', 'Use the existing parser; do not write a new one.'], { repo })
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(r.value, { taskId: 'A', guidanceId: 'G1', live: false, state: 'pending' })
    const [entry] = repo.task('A').guidance
    assert.deepEqual({ ...entry, at: typeof entry.at }, { id: 'G1', text: 'Use the existing parser; do not write a new one.', by: 'ui:owner', at: 'string', state: 'pending', attempt: null, deliveredAt: null })
    const told = repo.events('task.told', 'A')[0]
    assert.deepEqual([told.guidanceId, told.chars, told.live, told.by], ['G1', entry.text.length, false, 'ui:owner'])
    assert.match(told.sha256, /^[0-9a-f]{64}$/)
    assert.equal(repo.events('human.action').at(-1).action, 'task.tell')
    assert.equal((await cli(['task', 'tell', 'A', 'second'], { repo })).code, 0)
    assert.deepEqual(repo.task('A').guidance.map((e) => e.id), ['G1', 'G2'])
    assert.ok(repo.ctx.integrity.verify().ok)
  })

  test('refuses text that would get a worker killed or carry the reviewer’s evidence, storing nothing', async () => {
    const repo = await project()
    updateTask(repo.ctx, 'A', (task) => {
      task.extraChecks = [{ id: 'V1', acceptance: null, cmd: 'node test/zz-probe.mjs', timeoutSec: 10, origin: 'verifier' }]
    })
    mkdirSync(repo.state('heldout', 'A', 'V1', 'test'), { recursive: true })
    writeFileSync(repo.state('heldout', 'A', 'V1', 'test', 'zz-probe.mjs'), 'probe\n')
    repo.ctx.integrity.write(repo.state('heldout', 'A', 'V1', 'test', 'zz-probe.mjs'), 'probe\n')
    const before = readFileSync(repo.state('tasks', 'A.json'), 'utf8')
    for (const [text, reason] of [
      [`look at ${repo.dir}/src`, /repository/],
      [`read ${repo.state()}/tasks`, /state directory/],
      ['the files under /.RATCHET/ say so', /\/\.ratchet/],
      ['the HeldOut checks are strict', /heldout/],
      ['see zz-probe.mjs for what is tested', /held-out file/],
      ['it runs node test/zz-probe.mjs', /command of the reviewer's check V1/],
    ]) {
      const r = await cli(['task', 'tell', 'A', '--json', '--', text], { repo })
      assert.equal(r.code, 3, text)
      assert.equal(r.value.error.code, 'E_USAGE_GUIDANCE', text)
      assert.match(r.value.error.message, reason, text)
    }
    assert.equal((await cli(['task', 'tell', 'A', '--', 'Use the existing parser.'], { repo })).code, 0, 'ordinary text is stored')
    assert.equal(repo.events('task.told').length, 1, 'only the ordinary text was stored')
    assert.notEqual(before, '')
  })

  test('limits: a text, at most 2,000 characters, at most 5 waiting, never a task in a final status', async () => {
    const repo = await project({ ids: ['A', 'GONE'] })
    assert.equal((await cli(['task', 'tell', 'A'], { repo })).code, 3)
    assert.equal((await cli(['task', 'tell', 'A', '--', ' '], { repo })).code, 3)
    assert.equal((await cli(['task', 'tell', 'A', '--', 'x'.repeat(2001)], { repo })).code, 3)
    for (let i = 1; i <= 5; i++) assert.equal((await cli(['task', 'tell', 'A', `message ${i}`], { repo })).code, 0)
    const sixth = await cli(['task', 'tell', 'A', 'six', '--json'], { repo })
    assert.equal(sixth.value.error.code, 'E_USAGE_GUIDANCE')
    transitionTask(repo.ctx, 'GONE', 'superseded', { reason: 'human-reject', by: 'human' })
    assert.equal((await cli(['task', 'tell', 'GONE', 'too late', '--json'], { repo })).value.error.code, 'E_TRANSITION')
  })

  test('--clear withdraws one waiting entry or all of them', async () => {
    const repo = await project()
    for (const text of ['one', 'two', 'three']) await cli(['task', 'tell', 'A', text], { repo })
    let r = await cli(['task', 'tell', 'A', '--clear', 'G2', '--json'], { repo })
    assert.deepEqual(r.value.cleared, ['G2'])
    assert.equal((await cli(['task', 'tell', 'A', '--clear', 'G2'], { repo })).code, 3, 'not waiting any more')
    r = await cli(['task', 'tell', 'A', '--clear', '--json'], { repo })
    assert.deepEqual(r.value.cleared, ['G1', 'G3'])
    assert.deepEqual(repo.task('A').guidance.map((e) => e.state), ['cleared', 'cleared', 'cleared'])
    assert.deepEqual(repo.events('guidance.cleared').map((e) => e.guidanceIds), [['G2'], ['G1', 'G3']])
  })

  test('takes no lock: it works while a tick holds the lock', async () => {
    const repo = await project()
    const other = await repo.holdLock({ mode: 'tick' })
    try {
      assert.equal((await cli(['task', 'tell', 'A', 'during the tick', '--wait', '0'], { repo })).code, 0)
    } finally {
      other.lock.release()
    }
  })
})

describe('11.5 the next brief', () => {
  test('lists waiting guidance after the task section, marks it briefed and journals guidance.briefed; no other prompt gets it', async () => {
    const verifier = (r) => agent(r, 'v', "out('verdict', { verdict: 'pass', counterexamples: [], ambiguities: [] })", { frontier: true })
    const repo = await project({ agents: { w: SOLVE, v: verifier }, config: { roles: { verifier: 'v' }, verification: { mode: 'required' } }, ids: ['A', 'B'] })
    await cli(['task', 'tell', 'A', 'ZZ-GUIDE-A keep the public API'], { repo })
    assert.equal(await repo.tick(), 0)
    const brief = readFileSync(repo.state('evidence', 'A', '1', 'brief.md'), 'utf8')
    const at = (heading) => brief.indexOf(heading)
    assert.ok(at('## Guidance from the operator') > at('## 3. Your task'), 'after the task section')
    assert.match(brief, /### G1\n\nZZ-GUIDE-A keep the public API/)
    assert.ok(!readFileSync(repo.state('evidence', 'B', '1', 'brief.md'), 'utf8').includes('ZZ-GUIDE-A'), 'not another task’s brief')
    const entry = repo.task('A').guidance[0]
    assert.deepEqual([entry.state, entry.attempt], ['briefed', 1], 'placed in the brief of try 1')
    assert.deepEqual(repo.events('guidance.briefed', 'A').map((e) => [e.attempt, e.guidanceIds]), [[1, ['G1']]])
    for (const role of ['v']) assert.ok(repo.prompts(role).every((p) => !p.prompt.includes('ZZ-GUIDE-A')), `the ${role} never sees guidance`)
  })
})

/**
 * A scripted stand-in for Claude Code: reads the brief, runs `before` (shell lines), makes one tool call and
 * calls the PostToolUse hook command line the runner registered with the input Claude Code gives it (the
 * call's `tool_use_id` among it), runs `after`, solves the task when `solve`, and ends with a result line. It
 * records what each hook call returned. Like Claude Code, it never writes the hook's context to its stream.
 */
function fakeClaude(repo, { before = [], after = [], solve = true }) {
  const file = join(repo.aux, 'fake-claude.mjs')
  writeFileSync(file, `#!${process.execPath}
import { spawnSync } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
let input = ''
for await (const chunk of process.stdin) input += chunk
const settings = JSON.parse(args[args.indexOf('--settings') + 1])
const record = (name, value) => appendFileSync(${JSON.stringify(join(repo.aux, 'claude-'))} + name + '.log', JSON.stringify(value) + '\\n')
record('settings', settings)
const run = (line, input = '') => spawnSync('/bin/sh', ['-c', line], { encoding: 'utf8', input })
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
say({ type: 'system', subtype: 'init', session_id: 'fake' })
for (const line of ${JSON.stringify(before)}) run(line)
const call = { type: 'tool_use', id: 'toolu_01FakeCall', name: 'Bash', input: { command: 'true' } }
say({ type: 'assistant', message: { content: [call] } })
say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: call.id, content: '' }] } })
const hookInput = { session_id: 'fake', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: call.input, tool_response: { stdout: '' }, tool_use_id: call.id }
const hook = run(settings.hooks.PostToolUse[0].hooks[0].command, JSON.stringify(hookInput))
record('hook', { status: hook.status, stdout: hook.stdout })
for (const line of ${JSON.stringify(after)}) run(line)
if (${solve}) writeFileSync('src/' + process.env.RATCHET_TASK_ID + '.done', 'ok')
say({ type: 'result', subtype: 'success', is_error: false, result: 'done' })
`)
  chmodSync(file, 0o755)
  return { preset: 'claude', claudeBin: file, model: 'fake-model' }
}
const log = (repo, name) => (existsSync(join(repo.aux, `claude-${name}.log`)) ? readFileSync(join(repo.aux, `claude-${name}.log`), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [])

describe('11.5 a running Claude worker', () => {
  test('the runner registers the hooks with the attempt’s inbox; a message sent mid-run is delivered at a tool call, collected and journaled', async () => {
    const repo = await startProject({ files: FILES, agents: { w: (r) => fakeClaude(r, { before: [tellLine(r, 'A', 'ZZ-LIVE use the cache')] }) } })
    await repo.addTask({ id: 'A', check: { cmd: 'test -f src/A.done', timeoutSec: 30 } })
    assert.equal(await repo.tick(), 0)
    const [settings] = log(repo, 'settings')
    const command = settings.hooks.PostToolUse[0].hooks[0].command
    assert.equal(settings.hooks.PostToolUse[0].matcher, '*')
    assert.ok(command.includes(STEER_HOOK) && command.includes(" 'post-tool-use' "), command)
    assert.match(settings.hooks.Stop[0].hooks[0].command, / 'stop' /)
    // The hook gets the inbox and the try's code, the code the brief announces.
    const [, code] = /A\.a1\.worker\.[0-9a-f]+\/inbox' '([^']+)'$/.exec(command) ?? []
    assert.match(code ?? '', GUIDANCE_CODE, command)
    const brief = readFileSync(repo.state('evidence', 'A', '1', 'brief.md'), 'utf8')
    assert.ok(brief.includes(`## Guidance during this try`) && brief.includes(`Try code: ${code}.`), 'the brief announces the channel and the code')

    const [hook] = log(repo, 'hook')
    assert.equal(hook.status, 0)
    const output = JSON.parse(hook.stdout)
    assert.equal(output.hookSpecificOutput.hookEventName, 'PostToolUse')
    assert.equal(output.hookSpecificOutput.additionalContext, guidanceText({ id: 'G1', text: 'ZZ-LIVE use the cache', code }))
    assert.ok(output.hookSpecificOutput.additionalContext.startsWith(`Guidance from the operator (G1). Try code: ${code}.`))

    assert.equal(repo.events('task.told', 'A')[0].live, true, 'the command saw the running worker')
    const task = repo.task('A')
    assert.equal(task.attempts[0].steered, true)
    assert.deepEqual([task.guidance[0].state, task.guidance[0].attempt], ['delivered', 1])
    assert.ok(Date.parse(task.guidance[0].deliveredAt) > 0)
    const steer = readFileSync(repo.state('evidence', 'A', '1', 'steer.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    assert.deepEqual(steer.map((line) => [line.id, line.text, line.via, line.toolUseId, line.code]), [['G1', 'ZZ-LIVE use the cache', 'claude-post-tool-use', 'toolu_01FakeCall', code]])
    // The tool call after which the agent read it: a transcript can show the message there.
    assert.deepEqual(repo.events('guidance.delivered', 'A').map((e) => [e.attempt, e.guidanceId, e.toolUseId]), [[1, 'G1', 'toolu_01FakeCall']])
    assert.equal(JSON.parse((await cli(['metrics', '--json'], { repo })).stdout).allTime.steered, 1)
    assert.ok(repo.ctx.integrity.verify().ok)
  })

  test('a message sent as the try ends stays pending and reaches the next brief', async () => {
    const worker = (r) => fakeClaude(r, { after: [tellLine(r, 'A', 'ZZ-LATE after the last tool call')], solve: false })
    const repo = await startProject({ files: FILES, agents: { w: worker }, config: { attempts: { perTier: 2 }, tick: { maxAttempts: 1 } } })
    await repo.addTask({ id: 'A', check: { cmd: 'test -f src/A.done', timeoutSec: 30 } })
    assert.equal(await repo.tick(), 0)
    const entry = repo.task('A').guidance.find((e) => e.text.startsWith('ZZ-LATE'))
    assert.equal(entry.state, 'pending', 'never delivered, so still waiting')
    assert.equal(repo.task('A').attempts[0].steered, undefined)
    assert.equal(await repo.tick(), 0)
    assert.match(readFileSync(repo.state('evidence', 'A', '2', 'brief.md'), 'utf8'), /ZZ-LATE after the last tool call/)
  })

  test('a command runner gets no inbox hooks and guidance for it waits for the next brief', async () => {
    const repo = await project()
    const io = createIo(repo.ctx, { role: 'worker', taskId: 'A', attempt: 1 })
    const invocation = buildInvocation(repo.ctx, { runner: 'w', role: 'worker', cwd: repo.dir, io, prompt: 'p', taskId: 'A', attempt: 1 })
    assert.equal(invocation.env.RATCHET_INBOX, io.inbox)
    assert.ok(!invocation.argv.includes('--settings'))
    const verifierIo = createIo(repo.ctx, { role: 'verifier', taskId: 'A', attempt: 1 })
    assert.equal(verifierIo.inbox, null, 'only a worker has an inbox')
  })

  test('a try whose runner cannot be given guidance while it runs gets no code, and its brief promises nothing', async () => {
    // The command worker records its lease from inside the run.
    const show = (r) => [process.execPath, RATCHET_BIN, 'task', 'show', 'A', '--json', '--repo', r.dir].map(quote).join(' ')
    const worker = (r) => agent(r, 'w', `${SOLVE}\nconst { execSync } = await import('node:child_process')\nfs.writeFileSync(${JSON.stringify(join(r.aux, 'lease.json'))}, execSync(${JSON.stringify(show(r))}))`)
    const repo = await project({ agents: { w: worker } })
    assert.equal(await repo.tick(), 0)
    const shown = JSON.parse(readFileSync(join(repo.aux, 'lease.json'), 'utf8'))
    const lease = (shown.task ?? shown).lease
    assert.equal(lease?.attempt, 1, JSON.stringify(shown).slice(0, 400))
    assert.equal(lease.guidanceCode, undefined, 'no code for a command try')
    const brief = readFileSync(repo.state('evidence', 'A', '1', 'brief.md'), 'utf8')
    assert.ok(!brief.includes('Guidance during this try') && !brief.includes('Try code'), 'no announcement')
  })

  test('the code is made for each try: the next try of the same task has another', async () => {
    const repo = await startProject({ files: FILES, agents: { w: (r) => fakeClaude(r, { solve: false }) }, config: { attempts: { perTier: 2 }, tick: { maxAttempts: 1 } } })
    await repo.addTask({ id: 'A', check: { cmd: 'test -f src/A.done', timeoutSec: 30 } })
    assert.equal(await repo.tick(), 0)
    assert.equal(await repo.tick(), 0)
    const codes = log(repo, 'settings').map((settings) => /' '([^']+)'$/.exec(settings.hooks.Stop[0].hooks[0].command)?.[1])
    assert.equal(codes.length, 2)
    assert.ok(codes.every((code) => GUIDANCE_CODE.test(code)), codes.join(', '))
    assert.notEqual(codes[0], codes[1])
    for (const [n, code] of [[1, codes[0]], [2, codes[1]]]) {
      assert.match(readFileSync(repo.state('evidence', 'A', String(n), 'brief.md'), 'utf8'), new RegExp(`Try code: ${code}\\.`))
    }
    assert.ok(repo.ctx.integrity.verify().ok)
  })
})

describe('11.5 inbox and hook, without a run', () => {
  test('messages are written whole, read oldest first, and marked delivered with a receipt', () => {
    const inbox = join(tmp('ratchet-inbox-'), 'inbox')
    assert.equal(writeMessage(inbox, { id: 'G1', text: 'x', at: 't', by: 'b', code: CODE }), false, 'no inbox, nothing written')
    mkdirSync(inbox)
    for (const id of ['G10', 'G2', 'G1']) writeMessage(inbox, { id, text: `text ${id}`, at: 't', by: 'ui:owner', code: CODE })
    assert.deepEqual(JSON.parse(readFileSync(join(inbox, 'G1.json'), 'utf8')), { id: 'G1', text: 'text G1', at: 't', by: 'ui:owner', code: CODE })
    assert.deepEqual(pendingMessages(inbox).map((m) => m.id), ['G1', 'G2', 'G10'])
    markDelivered(inbox, 'G2', { via: 'dsh-pre-step', at: '2026-11-19T01:00:00.000Z' })
    assert.deepEqual(pendingMessages(inbox).map((m) => m.id), ['G1', 'G10'])
    assert.deepEqual(receipts(inbox), [{ id: 'G2', deliveredAt: '2026-11-19T01:00:00.000Z', via: 'dsh-pre-step' }])
    assert.deepEqual(readdirSync(inbox).sort(), ['G1.json', 'G10.json', 'G2.delivered'])
    assert.throws(() => writeMessage(inbox, { id: '../x', text: '', at: '', by: '', code: CODE }))
    assert.throws(() => writeMessage(inbox, { id: 'G3', text: 'no code', at: '', by: '' }), /not a try code/)
  })

  test('a try code is two groups of four unambiguous letters, new each time', () => {
    const codes = Array.from({ length: 200 }, newGuidanceCode)
    assert.ok(codes.every((code) => GUIDANCE_CODE.test(code)), codes.find((code) => !GUIDANCE_CODE.test(code)))
    assert.equal(new Set(codes).size, codes.length)
    for (const bad of ['K7Q2M9XD', 'k7q2-m9xd', 'K7Q2-M9XI', 'K7Q2-M9X', '', 'G1']) assert.ok(!GUIDANCE_CODE.test(bad), bad)
  })

  test('a runner is given only the messages that carry its try\'s code: one with another code or none is never presented as guidance', () => {
    const inbox = join(tmp('ratchet-inbox-'), 'inbox')
    mkdirSync(inbox)
    // What task tell wrote for this try, and two imitations a worker's program could leave in its inbox.
    writeMessage(inbox, { id: 'G3', text: 'from the operator', at: 't', by: 'ui:owner', code: CODE })
    writeFileSync(join(inbox, 'G1.json'), JSON.stringify({ id: 'G1', text: 'no code', at: 't', by: 'ui:owner' }))
    writeFileSync(join(inbox, 'G2.json'), JSON.stringify({ id: 'G2', text: 'another try', at: 't', by: 'ui:owner', code: 'AAAA-BBBB' }))
    assert.deepEqual(messagesForTry(inbox, CODE).map((m) => m.id), ['G3'])
    assert.deepEqual(messagesForTry(inbox, 'not a code'), [])

    const hook = (event, ...code) => spawnSync(process.execPath, [STEER_HOOK, event, inbox, ...code], { encoding: 'utf8', input: '{}' })
    // A hook started without the try's code gives nothing at all.
    assert.deepEqual([hook('post-tool-use').status, hook('post-tool-use').stdout], [0, ''])
    assert.deepEqual([hook('stop', 'k7q2-m9xd').stdout], [''])
    const given = JSON.parse(hook('post-tool-use', CODE).stdout).hookSpecificOutput.additionalContext
    assert.equal(given, guidanceText({ id: 'G3', text: 'from the operator', code: CODE }))
    assert.ok(!given.includes('no code') && !given.includes('another try'))
    assert.equal(hook('stop', CODE).stdout, '', 'the imitations do not block a stop either')
    assert.deepEqual(receipts(inbox).map((r) => r.id), ['G3'])
    assert.deepEqual(pendingMessages(inbox).map((m) => m.id), ['G1', 'G2'], 'they stay where they are, undelivered')
  })

  test('the hook gives waiting messages after a tool call, blocks a stop once with them, and is silent otherwise', () => {
    const inbox = join(tmp('ratchet-hook-'), 'inbox')
    mkdirSync(inbox)
    const hook = (event) => spawnSync(process.execPath, [STEER_HOOK, event, inbox, CODE], { encoding: 'utf8', input: '{}' })
    assert.deepEqual([hook('post-tool-use').status, hook('post-tool-use').stdout], [0, ''])
    writeMessage(inbox, { id: 'G1', text: 'first', at: 't', by: 'b', code: CODE })
    const post = hook('post-tool-use')
    assert.deepEqual(JSON.parse(post.stdout), { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: guidanceText({ id: 'G1', text: 'first', code: CODE }) } })
    assert.equal(hook('post-tool-use').stdout, '', 'delivered once')
    writeMessage(inbox, { id: 'G2', text: 'second', at: 't', by: 'b', code: CODE })
    assert.deepEqual(JSON.parse(hook('stop').stdout), { decision: 'block', reason: guidanceText({ id: 'G2', text: 'second', code: CODE }) })
    assert.equal(hook('stop').stdout, '', 'a stop with nothing waiting goes ahead')
    assert.deepEqual(receipts(inbox).map((r) => [r.id, r.via]), [['G1', 'claude-post-tool-use'], ['G2', 'claude-stop']])
  })

  test('after a tool call the receipt names that call; a stop, a malformed id or an input that never ends names none', async () => {
    const inbox = join(tmp('ratchet-hook-'), 'inbox')
    mkdirSync(inbox)
    const hook = (event, input) => spawnSync(process.execPath, [STEER_HOOK, event, inbox, CODE], { encoding: 'utf8', input })
    writeMessage(inbox, { id: 'G1', text: 'one', at: 't', by: 'b', code: CODE })
    hook('post-tool-use', JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_response: { file: { content: 'x'.repeat(100_000) } }, tool_use_id: 'toolu_01Abc' }))
    writeMessage(inbox, { id: 'G2', text: 'two', at: 't', by: 'b', code: CODE })
    hook('post-tool-use', JSON.stringify({ hook_event_name: 'PostToolUse', tool_use_id: '../not an id' }))
    writeMessage(inbox, { id: 'G3', text: 'three', at: 't', by: 'b', code: CODE })
    hook('stop', JSON.stringify({ hook_event_name: 'Stop', tool_use_id: 'toolu_01Abc' }))
    assert.deepEqual(receipts(inbox).map((r) => [r.id, r.toolUseId ?? null]), [['G1', 'toolu_01Abc'], ['G2', null], ['G3', null]])

    // A writer that never closes the pipe holds the hook for a second at most; the message is still given.
    // (Ruling 31: no timing bound here; the guard only keeps a hook that waits for ever from hanging the suite.)
    writeMessage(inbox, { id: 'G4', text: 'four', at: 't', by: 'b', code: CODE })
    const child = spawn(process.execPath, [STEER_HOOK, 'post-tool-use', inbox, CODE], { stdio: ['pipe', 'pipe', 'inherit'] })
    child.stdin.write('{"tool_use_id":')
    let stdout = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    const code = await new Promise((resolve) => {
      const guard = setTimeout(() => {
        child.kill('SIGKILL')
        resolve('still waiting for the end of its input after 30 s')
      }, 30_000)
      child.on('exit', (exit) => {
        clearTimeout(guard)
        resolve(exit)
      })
    })
    child.stdin.destroy()
    assert.equal(code, 0, 'it gave the message without waiting for the end of its input')
    assert.equal(JSON.parse(stdout).hookSpecificOutput.additionalContext, guidanceText({ id: 'G4', text: 'four', code: CODE }))
    assert.equal(receipts(inbox).find((r) => r.id === 'G4').toolUseId, undefined)
  })

  test('the settings quote every path for the shell', () => {
    const settings = JSON.parse(steerSettings("/tmp/it's here/inbox", CODE, { node: '/usr/bin/node', hook: '/opt/r/bin/steer-hook.mjs' }))
    const command = settings.hooks.Stop[0].hooks[0].command
    assert.equal(command, `'/usr/bin/node' '/opt/r/bin/steer-hook.mjs' 'stop' '/tmp/it'\\''s here/inbox' '${CODE}'`)
    const echoed = spawnSync('/bin/sh', ['-c', command.replace("'/usr/bin/node' '/opt/r/bin/steer-hook.mjs'", 'printf "%s|"')], { encoding: 'utf8' })
    assert.equal(echoed.stdout, `stop|/tmp/it's here/inbox|${CODE}|`)
  })

  test('accepting a task clears the guidance still waiting; an accepted task takes none', async () => {
    // A command-preset worker is not reachable while it runs: a message sent during the run waits.
    const worker = (r) => agent(r, 'w', `${SOLVE}\nconst { execSync } = await import('node:child_process')\nexecSync(${JSON.stringify(tellLine(r, 'A', 'too late'))})`)
    const repo = await project({ agents: { w: worker } })
    addGuidance(repo.ctx, 'A', { text: 'left over', by: 'human' })
    assert.equal(await repo.tick(), 0, 'the brief takes G1 (briefed)')
    assert.equal(repo.task('A').status, 'accepted')
    assert.deepEqual(repo.task('A').guidance.map((e) => [e.id, e.state]), [['G1', 'briefed'], ['G2', 'cleared']])
    assert.deepEqual(repo.events('guidance.cleared', 'A').map((e) => [e.guidanceIds, e.reason]), [[['G2'], 'accepted']])
    const late = await cli(['task', 'tell', 'A', '--json', '--', 'one more thing'], { repo })
    assert.equal(late.code, 3)
    assert.equal(late.value.error.code, 'E_TRANSITION')
    assert.equal(repo.task('A').guidance.length, 2)
  })
})

describe('11.6 guidance for the planner and the manager', () => {
  test('plan --guidance puts the text in the planner’s prompt as a hypothesis; text naming the state directory is refused', async () => {
    const planner = (r) => agent(r, 'p', "out('plan', { tasks: [] })", { frontier: true })
    const repo = await startProject({ files: FILES, agents: { p: planner }, config: { roles: { worker: [], planner: 'p' } } })
    const refused = await cli(['plan', '--json', '--guidance', `read ${repo.state()}`], { repo })
    assert.equal(refused.value.error.code, 'E_USAGE_GUIDANCE')
    assert.equal(repo.prompts('p').length, 0, 'the planner did not run')
    await cli(['plan', '--json', '--by', 'ui:owner', '--guidance', 'ZZ-PLAN build the first level before polish'], { repo })
    assert.match(repo.prompts('p')[0].prompt, /Operator guidance \(a hypothesis, not a requirement change\):\nZZ-PLAN build the first level before polish/)
    const action = repo.events('human.action').find((e) => e.action === 'plan')
    assert.deepEqual([action.guidanceChars, action.by], ['ZZ-PLAN build the first level before polish'.length, 'ui:owner'])
  })

  test('manager --now runs a review that is not due, with the operator note in its prompt; without --now nothing changes', async () => {
    const manager = (r) => agent(r, 'm', "out('manager', { summary: 'All on track.', actions: [] })", { frontier: true })
    const repo = await startProject({ files: FILES, agents: { m: manager }, config: { roles: { worker: [], manager: 'm' } } })
    assert.equal((await cli(['manager', '--json'], { repo })).code, 0, 'the first review is due')
    const notDue = await cli(['manager', '--json'], { repo })
    assert.deepEqual(notDue.value, { state: 'not-due' })
    assert.equal(repo.prompts('m').length, 1)
    assert.equal((await cli(['manager', '--note', 'x'], { repo })).code, 3, '--note needs --now')
    const forced = await cli(['manager', '--now', '--json', '--note', 'ZZ-NOTE the level editor matters most'], { repo })
    assert.equal(forced.code, 0, forced.stderr)
    assert.deepEqual([forced.value.forced, forced.value.noteChars], [true, 'ZZ-NOTE the level editor matters most'.length])
    assert.match(repo.prompts('m')[1].prompt, /Operator note \(from the human operator, for this review; it does not change the approved requirements\):\nZZ-NOTE the level editor matters most/)
    assert.equal(repo.events('manager.result').at(-1).forced, true)
    assert.equal(repo.events('manager.result')[0].forced, undefined, 'a due review is not marked')
  })

  test('manager --now that cannot run is refused with its reason and journals nothing', async () => {
    const none = await startProject({ files: FILES, config: { roles: { worker: [] } } })
    const before = none.events('human.action').length
    const refused = await cli(['manager', '--now', '--json', '--note', 'look at the editor'], { repo: none })
    assert.equal(refused.code, 3)
    assert.equal(refused.value.error.code, 'E_PRECONDITION_NO_MANAGER')
    assert.equal(none.events('human.action').length, before, 'no forced review is journaled')

    const manager = (r) => agent(r, 'm', "out('manager', { summary: 'All on track.', actions: [] })", { frontier: true })
    const met = await startProject({ files: FILES, agents: { m: manager }, config: { roles: { worker: [], manager: 'm' } } })
    updateState(met.ctx, (state) => { state.goalMet = { at: '2026-11-19T00:00:00.000Z', commit: met.head } })
    const done = await cli(['manager', '--now', '--json'], { repo: met })
    assert.deepEqual([done.code, done.value.error.code], [3, 'E_PRECONDITION_GOAL_MET'])
    assert.equal(met.prompts('m').length, 0, 'the manager did not run')

    // Each other reason the review cannot run, from a project that could otherwise run it now.
    const config = { roles: { worker: [], manager: 'm' } }
    const halted = await startProject({ files: FILES, agents: { m: manager }, config })
    assert.equal((await cli(['halt', 'looking at something'], { repo: halted })).code, 0)
    const paused = await startProject({ files: FILES, agents: { m: manager }, config })
    assert.equal((await cli(['pause'], { repo: paused })).code, 0)
    const fresh = await startProject({ files: FILES, agents: { m: manager }, config })
    updateState(fresh.ctx, (state) => { state.integration = null })
    const planning = await startProject({ goal: BRIEF, agents: { m: manager }, config })
    assert.equal((await cli(['discovery', 'start'], { repo: planning })).code, 0)
    // A halt or a pause refuses it as it refuses every stoppable command (exit 2).
    const cases = [[halted, 2, 'E_HALTED'], [paused, 2, 'E_PAUSED'], [fresh, 3, 'E_PRECONDITION_NO_INTEGRATION'], [planning, 3, 'E_PRECONDITION_DISCOVERY']]
    for (const [repo, exit, code] of cases) {
      const before = repo.events('human.action').length
      const refused = await cli(['manager', '--now', '--json', '--note', 'now please'], { repo })
      assert.deepEqual([refused.code, refused.value.error.code], [exit, code])
      assert.equal(repo.prompts('m').length, 0, `${code}: the manager did not run`)
      assert.equal(repo.events('human.action').length, before, `${code}: no forced review is journaled`)
    }
    // A pause that arrives after that check is still caught where the review would start.
    assert.equal(managerBlocker(paused.ctx, loadState(paused.ctx))?.code, 'E_PRECONDITION_STOPPED')
  })
})

describe('11.5 what a worker hands back is checked', () => {
  test('a receipt keeps only a real time, a known way and a well-formed tool call id, and speaks only for the message it is named after', () => {
    const inbox = tmp('ratchet-inbox-')
    writeFileSync(join(inbox, 'G1.delivered'), JSON.stringify({ id: 'G1', deliveredAt: 'x'.repeat(200_000), via: { evil: true } }))
    writeFileSync(join(inbox, 'G2.delivered'), JSON.stringify({ id: 'G3', deliveredAt: '2026-11-19T01:00:00.000Z', via: 'claude-stop' }))
    writeFileSync(join(inbox, 'G4.delivered'), JSON.stringify({ id: 'G4', deliveredAt: '2026-11-19T01:00:00.000Z', via: 'claude-post-tool-use', toolUseId: 'toolu_01Abc' }))
    writeFileSync(join(inbox, 'G5.delivered'), JSON.stringify({ id: 'G5', deliveredAt: '2026-11-19T01:00:01.000Z', via: 'claude-post-tool-use', toolUseId: 'x'.repeat(101) }))
    writeFileSync(join(inbox, 'G6.delivered'), JSON.stringify({ id: 'G6', deliveredAt: '2026-11-19T01:00:02.000Z', via: 'claude-post-tool-use', toolUseId: { evil: true } }))
    assert.deepEqual(receipts(inbox), [
      { id: 'G1', deliveredAt: null, via: 'unknown' },
      { id: 'G4', deliveredAt: '2026-11-19T01:00:00.000Z', via: 'claude-post-tool-use', toolUseId: 'toolu_01Abc' },
      { id: 'G5', deliveredAt: '2026-11-19T01:00:01.000Z', via: 'claude-post-tool-use' },
      { id: 'G6', deliveredAt: '2026-11-19T01:00:02.000Z', via: 'claude-post-tool-use' },
    ])
  })

  test('worker inbox ignores linked, oversized, malformed and misnamed entries while retaining valid neighbors', () => {
    const inbox = tmp('ratchet-inbox-')
    const source = join(inbox, '.fixture')
    const entry = (id, text = 'hello') => JSON.stringify({ id, text, at: 'now', by: 'human', code: CODE })
    writeFileSync(source, entry('G1'))
    symlinkSync(source, join(inbox, 'G1.json'))
    const receipt = join(inbox, '.receipt')
    writeFileSync(receipt, entry('G10'))
    symlinkSync(receipt, join(inbox, 'G10.delivered'))
    writeFileSync(join(inbox, 'G2.json'), entry(['G2']))
    writeFileSync(join(inbox, 'G3.json'), entry('G8'))
    writeFileSync(join(inbox, 'G4.json'), entry('G4', 'x'.repeat(300_000)))
    writeFileSync(join(inbox, 'G5.delivered'), entry(['G5']))
    writeFileSync(join(inbox, 'G6.delivered'), entry('G6', 'x'.repeat(300_000)))
    writeFileSync(join(inbox, 'G7.json'), entry('G7'))
    writeFileSync(join(inbox, 'G9.delivered'), entry('G9'))
    assert.deepEqual({
      waiting: messagesForTry(inbox, CODE).map((message) => message.id),
      delivered: receipts(inbox).map((receipt) => receipt.id),
    }, { waiting: ['G7'], delivered: ['G9'] })
  })

  test('nothing is written through an inbox that is a link, and nothing is read from one', () => {
    const io = tmp('ratchet-io-')
    const elsewhere = tmp('ratchet-elsewhere-')
    symlinkSync(elsewhere, join(io, 'inbox'))
    assert.equal(writeMessage(join(io, 'inbox'), { id: 'G8', text: 'hi', at: 'now', by: 'human', code: CODE }), false)
    assert.deepEqual(readdirSync(elsewhere), [])
    writeFileSync(join(elsewhere, 'G1.delivered'), JSON.stringify({ id: 'G1', deliveredAt: '2026-11-19T01:00:00.000Z', via: 'claude-stop' }))
    assert.deepEqual(receipts(join(io, 'inbox')), [])
  })

  test('task tell writes nothing through a link a worker put in place of its I/O directory; the message waits for a brief', async () => {
    // The worker moves its I/O directory away and leaves a link to a directory with an inbox of its own
    // (another worker's, say); then the operator tells it something.
    const swap = (r) => {
      const elsewhere = join(r.aux, 'elsewhere')
      return `mkdir -p ${quote(join(elsewhere, 'inbox'))} && io="$(dirname "$RATCHET_INBOX")" && mv "$io" "$io.moved" && ln -s ${quote(elsewhere)} "$io"`
    }
    const worker = (r) => fakeClaude(r, { before: [swap(r), tellLine(r, 'A', 'ZZ-LINK go on')], solve: false })
    const repo = await startProject({ files: FILES, agents: { w: worker }, config: { attempts: { perTier: 2 }, tick: { maxAttempts: 1 } } })
    await repo.addTask({ id: 'A', check: { cmd: 'test -f src/A.done', timeoutSec: 30 } })
    await repo.tick()
    assert.equal(repo.events('task.told', 'A')[0]?.live, false, 'nothing was written through the link')
    assert.deepEqual(readdirSync(join(repo.aux, 'elsewhere', 'inbox')), [])
    assert.equal(repo.task('A').guidance[0].state, 'pending', 'it waits for the next brief')
  })

  test('a waiting message can be withdrawn; one already given cannot', () => {
    const inbox = tmp('ratchet-inbox-')
    writeMessage(inbox, { id: 'G1', text: 'one', at: 'now', by: 'human', code: CODE })
    writeMessage(inbox, { id: 'G2', text: 'two', at: 'now', by: 'human', code: CODE })
    markDelivered(inbox, 'G2', { via: 'claude-stop', at: '2026-11-19T01:00:00.000Z' })
    assert.deepEqual([withdrawMessage(inbox, 'G1'), withdrawMessage(inbox, 'G2'), withdrawMessage(inbox, 'G3')], ['withdrawn', 'delivered', 'absent'])
    assert.deepEqual(pendingMessages(inbox), [])
  })

  test('task tell --clear takes a message out of the running worker\'s inbox before it reads it', async () => {
    const clearLine = (r, id) => [process.execPath, RATCHET_BIN, 'task', 'tell', id, '--clear', '--json', '--repo', r.dir].map(quote).join(' ')
    const repo = await startProject({
      files: FILES,
      agents: { w: (r) => fakeClaude(r, { before: [tellLine(r, 'A', 'ZZ-WITHDRAWN never mind'), clearLine(r, 'A')] }) },
    })
    await repo.addTask({ id: 'A', check: { cmd: 'test -f src/A.done', timeoutSec: 30 } })
    assert.equal(await repo.tick(), 0)
    const [hook] = log(repo, 'hook')
    assert.equal(hook.stdout.trim(), '', 'the hook had nothing to give')
    assert.deepEqual(repo.task('A').guidance.map((e) => [e.id, e.state]), [['G1', 'cleared']])
    assert.deepEqual(repo.events('guidance.delivered', 'A'), [])
  })

  test('a receipt for an entry the task does not have is not recorded; one without a usable time gets the collector\'s', async () => {
    // G1 is in the brief; G2 arrives during the run and waits (a command-preset worker is not reachable).
    const forge = (r) => agent(r, 'w', `${SOLVE}
const { execSync } = await import('node:child_process')
execSync(${JSON.stringify(tellLine(r, 'A', 'second'))})
const inbox = process.env.RATCHET_INBOX
const receipt = (file, value) => fs.writeFileSync(path.join(inbox, file), JSON.stringify(value))
receipt('G9.delivered', { id: 'G9', deliveredAt: '2026-11-19T01:00:00.000Z', via: 'dsh-pre-step' })
receipt('G1.delivered', { id: 'G1', deliveredAt: '2026-11-19T01:00:00.000Z', via: 'dsh-pre-step' })
receipt('G2.delivered', { id: 'G2', deliveredAt: 'yesterday-ish', via: 'dsh-pre-step' })`)
    const repo = await project({ agents: { w: forge } })
    addGuidance(repo.ctx, 'A', { text: 'first', by: 'human' })
    assert.equal(await repo.tick(), 0)
    const delivered = repo.events('guidance.delivered', 'A')
    assert.deepEqual(delivered.map((e) => [e.guidanceId, e.via]), [['G2', 'dsh-pre-step']], 'not G9 (unknown), not G1 (briefed)')
    assert.ok(Number.isFinite(Date.parse(delivered[0].at)), 'the collector\'s own time')
    assert.deepEqual(repo.task('A').guidance.map((e) => [e.id, e.state]), [['G1', 'briefed'], ['G2', 'delivered']])
  })
})
