/**
 * Acceptance tests for docs/QUALITY.md section Q12 (the step record and the attention measures), through
 * the CLI with a scripted worker whose tool calls are known.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { agent, cleanup, initProject, makeRepo } from '../helpers/kit.mjs'

after(() => cleanup())

const FILES = { 'src/add.mjs': 'export const add = (a, b) => a - b\n', 'docs/notes.md': 'notes\n', 'test/check-add.mjs': "import { add } from '../src/add.mjs'\nif (add(2, 3) !== 5) process.exit(1)\n" }

/**
 * Reads three files (one outside the scope, one twice), fixes the task, runs the check tool (which
 * reports pass), then writes a note and reports: 8 calls, 4 before the first write, 2 after the pass.
 */
const WORKER = `
const check = (state) => { const callId = 'call_' + (++seq); emit({ type: 'tool_call', callId, tool: 'ratchet_run_check', input: {} }); emit({ type: 'tool_result', callId, status: 'completed', result: JSON.stringify({ id: 'check', state }) }) }
tool('read', { file_path: 'src/add.mjs' })
tool('bash', { command: 'cat test/check-add.mjs' })
tool('read', { file_path: 'docs/notes.md' })
tool('read', { file_path: 'src/add.mjs' })
write('src/add.mjs', 'export const add = (a, b) => a + b\\n')
check('pass')
tool('edit', { file_path: 'src/add.mjs', old_string: 'SECRET-OLD-TEXT', new_string: 'SECRET-NEW-TEXT' })
say('SECRET-MODEL-TEXT: I am done')
tool('ratchet_report', { status: 'done', summary: 'SECRET-SUMMARY' })
`

function project() {
  const repo = makeRepo({ files: FILES })
  initProject(repo, { config: { roles: { worker: ['w'] }, runners: { w: agent(repo, 'w', WORKER) }, project: { protected: ['test/**'] } } })
  repo.run(['task', 'add', '--title', 'Fix add', '--goal', 'add returns the sum', '--check', 'node test/check-add.mjs', '--scope', 'src/**'])
  repo.run(['tick'])
  return repo
}

test('a worker run leaves a step record without content, and its attention measures', () => {
  const repo = project()
  const task = repo.task('T0001')
  assert.equal(task.status, 'accepted')

  const text = readFileSync(repo.state('evidence', 'T0001', '1', 'steps.jsonl'), 'utf8')
  const steps = text.trim().split('\n').map((line) => JSON.parse(line))
  const calls = steps.filter((step) => step.k === 'call')
  assert.deepEqual(calls.map((step) => [step.name, step.kind, step.target]), [
    ['read', 'read', 'src/add.mjs'],
    ['bash', 'read', 'cat test/check-add.mjs'],
    ['read', 'read', 'docs/notes.md'],
    ['read', 'read', 'src/add.mjs'],
    ['write', 'write', 'src/add.mjs'],
    ['ratchet_run_check', 'check', 'check'],
    ['edit', 'write', 'src/add.mjs'],
    ['ratchet_report', 'report', null],
  ])
  assert.ok(steps.some((step) => step.k === 'result' && step.check === 'pass'))
  assert.ok(steps.some((step) => step.k === 'text' && step.chars > 0))
  assert.ok(steps.every((step) => Number.isInteger(step.t) && step.t >= 0))
  for (const secret of ['SECRET-OLD-TEXT', 'SECRET-NEW-TEXT', 'SECRET-MODEL-TEXT', 'SECRET-SUMMARY']) assert.equal(text.includes(secret), false, secret)

  const expected = { calls: 8, reads: 4, writes: 2, runs: 0, checks: 1, errors: 0, callsBeforeFirstWrite: 4, firstPassAtCall: 6, callsAfterFirstPass: 1, writesAfterFirstPass: 1, repeatedCalls: 1, longestReadRun: 4, readsOutsideScope: 1 }
  const { msToFirstPass, msAfterFirstPass, ...counted } = task.attempts[0].attention
  assert.deepEqual(counted, expected)
  assert.ok(msToFirstPass >= 0 && msAfterFirstPass >= 0)
  const end = repo.journal().find((event) => event.type === 'attempt.end')
  assert.equal(end.attention.callsAfterFirstPass, 1)

  const metrics = repo.json(['metrics'])
  assert.deepEqual([metrics.attention.runs, metrics.attention.calls, metrics.attention.reachedPass, metrics.attention.wroteAfterPass, metrics.attention.afterPassShare], [1, 8, 1, 1, 0.125])
  assert.match(repo.run(['metrics']).stdout, /attention: /)
})
