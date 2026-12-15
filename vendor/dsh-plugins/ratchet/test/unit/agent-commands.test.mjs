/**
 * FL-13, a command that waits for input cannot hold a cycle (FLOW.md F13). FL-10's reviewer wrote its
 * verdict, said its last word, and its process lived on for ten minutes on a `cat` waiting for input that
 * never came, while another task's next try waited for the cycle. With `agentCommands.contain: "on"` every
 * prompt says that commands get no input, a `claude` runner gets no background tasks and a command limit,
 * and a reviewer still running after its last word is stopped, its verdict standing. Off, as before.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { NO_INPUT_NOTE } from '../../src/agent-commands.mjs'
import { CAPABILITIES } from '../../src/cli.mjs'
import { validateConfig } from '../../src/config.mjs'
import { buildInvocation } from '../../src/runners.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const FILES = { 'src/A.txt': 'broken\n', 'src/B.txt': 'broken\n', 'test/keep.txt': 'kept\n' }
const WORKER = "write('src/' + TASK_ID + '.txt', 'fixed\\n')"
/**
 * A reviewer that writes its verdict, says its last word, and then waits, as Claude Code waited on the
 * command it had moved to the background: a `cat` whose input is a pipe nobody closes.
 */
const LINGERING = `out('verdict', { verdict: 'pass', counterexamples: [], ambiguities: [] })
emit({ type: 'final', sessionId: 'session-fake', reason: { kind: 'completed' }, text: 'verified' })
const { spawn } = await import('node:child_process')
const waiting = spawn('cat', [], { stdio: ['pipe', 'ignore', 'ignore'] })
await new Promise((resolve) => waiting.on('close', resolve))`
const REVIEW_LIMIT_SEC = 8

/** Tasks A and B ready, one try at a time, a reviewer required for each. */
async function lingerProject(agentCommands) {
  const p = await startProject({
    files: FILES,
    agents: { w: WORKER, v: LINGERING },
    config: {
      roles: { verifier: 'v' },
      verification: { mode: 'required', timeoutSec: REVIEW_LIMIT_SEC },
      tick: { maxAttempts: 2 },
      monitor: { pollSeconds: 0.2 },
      agentCommands,
    },
  })
  for (const id of ['A', 'B']) await p.addTask({ id, acceptance: [`src/${id}.txt reads fixed`], check: { cmd: `grep -qx fixed src/${id}.txt`, timeoutSec: 10 } })
  return p
}

const reviews = (p) => p.events('verify.result').map((event) => [event.taskId, event.decision, event.ms])

describe('a command that waits for input (FL-13)', () => {
  test('off: the reviewer that waits after its last word holds its task until its time limit, and the next task behind it', async () => {
    const p = await lingerProject({ contain: 'off' })
    const started = Date.now()
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    const [[taskId, decision, ms]] = reviews(p)
    assert.equal(taskId, 'A')
    assert.notEqual(decision, 'verified', 'a review cut by its time limit decides nothing')
    assert.ok(ms >= REVIEW_LIMIT_SEC * 1000, `the review of A took ${ms} ms`)
    assert.notEqual(p.task('A').status, 'accepted')
    assert.ok(Date.now() - started >= 2 * REVIEW_LIMIT_SEC * 1000, 'each review ran to its limit')
    assert.equal(p.events('run.lingered').length, 0)
    assert.ok(!readFileSync(join(p.ctx.stateDir, 'evidence', 'A', '1', 'brief.md'), 'utf8').includes(NO_INPUT_NOTE))
    assert.ok(p.prompts('v').every((entry) => !entry.prompt.includes(NO_INPUT_NOTE)))
  })

  test('on: the reviewer is stopped a second after its last word, its verdict stands, and the next task runs in the same cycle', async () => {
    const p = await lingerProject({ contain: 'on', afterFinalSec: 1 })
    const started = Date.now()
    assert.equal(await p.tick(), 0, p.logs.join('\n'))
    assert.deepEqual(['A', 'B'].map((id) => p.task(id).status), ['accepted', 'accepted'], p.logs.join('\n'))
    for (const [, decision, ms] of reviews(p)) {
      assert.equal(decision, 'verified')
      assert.ok(ms < REVIEW_LIMIT_SEC * 1000, `a review took ${ms} ms`)
    }
    assert.ok(Date.now() - started < REVIEW_LIMIT_SEC * 1000, 'both tries fit in less than one review limit')
    assert.deepEqual(p.events('run.lingered').map((event) => [event.role, event.runner, event.taskId, event.attempt, event.seconds]), [
      ['verifier', 'v', 'A', 1, 1], ['verifier', 'v', 'B', 1, 1],
    ])
    // The note ends the worker's brief as recorded and as sent, and every other role's prompt.
    const brief = readFileSync(join(p.ctx.stateDir, 'evidence', 'A', '1', 'brief.md'), 'utf8')
    assert.ok(brief.endsWith(`\n\n${NO_INPUT_NOTE}\n`))
    assert.equal(p.prompts('w')[0].prompt, brief)
    assert.ok(p.prompts('v').every((entry) => entry.prompt.endsWith(`\n\n${NO_INPUT_NOTE}\n`)))
  })

  test('a claude runner gets no background tasks and a command limit when on; the project and the runner may set their own', () => {
    const invocation = (agentCommands, { env = {}, runnerEnv = {} } = {}) => {
      const config = validateConfig({ version: 1, env, runners: { c: { preset: 'claude', model: 'claude-haiku-4-5', env: runnerEnv } }, roles: { worker: ['c'], verifier: 'c' }, ...(agentCommands ? { agentCommands } : {}) })
      const io = { dir: '/io', outDir: '/io/out', taskFile: '/io/task.json', reportFile: '/io/report.json', promptFile: '/io/prompt.md' }
      return buildInvocation({ config, env: { PATH: '/usr/bin' }, stateDir: '/state' }, { runner: 'c', role: 'verifier', cwd: '/work', io, prompt: 'review', taskId: 'A', attempt: 1 })
    }
    const on = invocation({ contain: 'on', commandTimeoutSec: 90 })
    assert.equal(on.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, '1')
    assert.equal(on.env.BASH_DEFAULT_TIMEOUT_MS, '90000')
    assert.equal(invocation({ contain: 'on' }, { env: { BASH_DEFAULT_TIMEOUT_MS: '300000' } }).env.BASH_DEFAULT_TIMEOUT_MS, '300000')
    assert.equal(invocation({ contain: 'on' }, { runnerEnv: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0' } }).env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, '0')
    // Off is the invocation as before, to the byte.
    assert.deepEqual(invocation({ contain: 'off' }), invocation(null))
    assert.equal(invocation(null).env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, undefined)
    assert.equal(invocation(null).stdin, 'review')
    assert.ok(CAPABILITIES.includes('agents.contained'))
  })
})

test('NX-11: the note asks for files to be written with the file-writing tool, never with a shell command that the plugin\'s scope guard and after-pass limit cannot see', () => {
  assert.match(NO_INPUT_NOTE, /file-writing tool/)
  assert.doesNotMatch(NO_INPUT_NOTE, /here-document|<</, 'a here-document is a shell write the guard does not see')
  assert.match(NO_INPUT_NOTE, /cat > file/, 'and still says why a bare `cat > file` hangs')
})
