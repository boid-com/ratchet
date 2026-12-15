/**
 * NX-13 (compatibility with the prior release): a project shaped as release da327fb writes it, with no key of a
 * later package in its configuration, runs as it did. The probe (`test/fixtures/off-unchanged/probe.mjs`) runs one
 * builder task through admission, a worker, the done gate, review and integration; `baseline.json` is that run on
 * da327fb itself, with its own `ratchet` and test kit. The worker's brief, the prompt it is sent and the reviewer's
 * prompt are byte for byte da327fb's (QL11: nothing pinned the classic brief before). The journal, the records and
 * the evidence keep every type, key and file da327fb wrote; what they gain is the list below, each the measure of a
 * package that is on by default, and nothing else.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { probe } from '../fixtures/off-unchanged/probe.mjs'

const BASELINE = JSON.parse(readFileSync(new URL('../fixtures/off-unchanged/baseline.json', import.meta.url), 'utf8'))
const ROOT = fileURLToPath(new URL('../..', import.meta.url))

/** What a project with no new option set gains, by the package that adds it. */
const GAINED = {
  types: { 'suite.measured': 'QE-2: how long the full suite took' },
  fields: {
    'attempt.end': { attention: 'QE-9', ranAt: 'QE-9', ranTo: 'QE-9' },
    'gate.result': { testMs: 'FL-11c: what the gate spent testing' },
    'human.action': { changes: 'FL-15: what trust accepted' },
    'tick.end': { phases: 'FL-2: where a cycle spent its time' },
  },
  attemptKeys: { attention: 'QE-9', verification: 'FL-5: the accepted try\'s review decision' },
  evidence: { 'FIX/1/steps.jsonl': 'QE-9: the step record' },
}

test('NX-13: off is unchanged: a da327fb project runs as it did, its brief and prompts byte for byte, its records gaining only the measures', async () => {
  const run = await probe(ROOT)
  assert.deepEqual([run.status, run.outcomes], [BASELINE.status, BASELINE.outcomes])
  // QL11: the classic brief, as recorded and as sent, and the reviewer's prompt.
  assert.equal(run.brief, BASELINE.brief)
  assert.equal(run.workerPrompt, BASELINE.workerPrompt)
  assert.equal(run.reviewerPrompt, BASELINE.reviewerPrompt)
  // The journal: the same events in the same order, and the measures.
  assert.deepEqual(run.types.filter((type) => !Object.hasOwn(GAINED.types, type)), BASELINE.types)
  for (const [type, fields] of Object.entries(BASELINE.fields)) {
    const now = run.fields[type] ?? []
    assert.deepEqual(fields.filter((field) => !now.includes(field)), [], `${type} keeps every field`)
    assert.deepEqual(now.filter((field) => !fields.includes(field)), Object.keys(GAINED.fields[type] ?? {}).sort(), `${type} gains only its measures`)
  }
  // The records and the evidence.
  assert.deepEqual(run.taskKeys, BASELINE.taskKeys)
  assert.deepEqual(run.stateKeys, BASELINE.stateKeys)
  assert.deepEqual(run.attemptKeys, [...BASELINE.attemptKeys, ...Object.keys(GAINED.attemptKeys)].sort())
  assert.deepEqual(run.evidence, [...BASELINE.evidence, ...Object.keys(GAINED.evidence)].sort())
})
