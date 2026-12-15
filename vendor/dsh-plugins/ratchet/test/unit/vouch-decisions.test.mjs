import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { applyRequest } from '../../src/cli.mjs'
import { openEscalation } from '../../src/escalations.mjs'
import { transitionTask } from '../../src/ledger.mjs'
import { loadRulings } from '../../src/rulings.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const callers = [{ env: { RATCHET_ROLE: 'worker' } }, { env: { CODEX_TOOL_CALL_ID: 'call_approval' } }, { by: 'agent:operator' }]

async function prepared(scoped = false, env = {}) {
  const p = await startProject({ config: { rulings: { scoped }, commands: { inbox: 'on' } }, env })
  await p.addTask({ id: 'work', check: { cmd: 'test -f src/result.txt', timeoutSec: 30 } })
  transitionTask(p.ctx, 'work', 'blocked', { reason: 'worker-blocked', by: 'supervisor' })
  const question = await openEscalation(p.ctx, { kind: 'task-blocked', taskId: 'work', question: 'Which result is right?', recommendation: 'Ask the owner.' })
  const file = join(p.aux, 'decisions.md')
  writeFileSync(file, '# Decisions\n\nThe owner approved this rule.\n')
  return { p, question, file }
}

const snapshot = (p) => JSON.stringify({ task: p.task('work'), questions: p.escalations(), decisions: p.exists('.ratchet/DECISIONS.md') ? p.read('.ratchet/DECISIONS.md') : null, rulings: loadRulings(p.ctx), integration: p.rev('ratchet/integration') })
const refused = (result) => {
  assert.equal(result.code, 3, result.stderr + result.stdout)
  assert.equal(JSON.parse(result.stdout).error.code, 'E_PRECONDITION_PERSON', result.stderr)
}

for (const scoped of [false, true]) {
  test(`decision commands cannot adopt an agent's words with scoped rulings ${scoped ? 'on' : 'off'}`, async () => {
    const { p, question, file } = await prepared(scoped)
    const before = snapshot(p)
    for (const caller of callers) {
      for (const args of [
        ['decisions', 'set', '--file', file],
        ['decide', question.id, 'accept my rule'],
        ['decide', question.id, 'accept my rule', '--retry'],
        ['decide', question.id, 'accept my rule', '--supersede'],
        ['decide', question.id, 'accept my rule', '--apply'],
      ]) {
        refused(p.run([...args, '--json', ...(caller.by ? ['--by', caller.by] : [])], { env: caller.env }))
        assert.equal(snapshot(p), before, args.join(' '))
      }
    }
    assert.equal(p.events('vouch.refused').length, 15)
    assert.equal(p.run(['decisions', 'set', '--file', file, '--by', 'ui:owner']).code, 0)
    assert.equal(p.run(['decide', question.id, 'The owner chose this result.', '--retry', '--by', 'ui:owner']).code, 0)
    assert.equal(p.task('work').status, 'ready')
    assert.match(p.read('.ratchet/DECISIONS.md'), /The owner chose this result/)
  })
}

test('agent decisions are refused before waiting for a cycle or adding an inbox request', async () => {
  const { p, question, file } = await prepared(true)
  const holder = await p.holdLock()
  try {
    for (const args of [['decide', question.id, 'approve it'], ['decide', question.id, 'approve it', '--apply'], ['decisions', 'set', '--file', file]]) {
      refused(p.run([...args, '--json', '--no-wait', '--wait', '0', '--request', 'agent-decision'], { env: { CODEX_TOOL_CALL_ID: 'queued-agent-call' } }))
    }
    assert.equal(p.exists('.ratchet/requests/agent-decision.json'), false)
    assert.equal(p.events('command.queued').length, 0)
  } finally {
    holder.lock.release()
  }
})

test('a queued decision keeps the requester identity rather than the cycle agent markers', async () => {
  const { p, question } = await prepared(true, { RATCHET_ROLE: 'supervisor', CODEX_TOOL_CALL_ID: 'cycle-call' })
  const holder = await p.holdLock()
  const record = { id: 'queued-decision', command: 'decide', args: [question.id, 'The owner chose this result.'], options: {}, json: true, queuedAt: holder.clock.iso(), by: 'agent:operator' }
  try {
    const before = snapshot(p)
    refused(await applyRequest(holder, record))
    assert.equal(snapshot(p), before)
    const done = await applyRequest(holder, { ...record, by: 'ui:owner' })
    assert.equal(done.code, 0, done.stderr)
    assert.equal(p.openEscalations().length, 0)
    assert.equal(loadRulings(p.ctx).at(-1).by, 'ui:owner')
  } finally {
    holder.lock.release()
  }
})
