/**
 * FLOW.md F6, the pure part: the number a measurement printed, when an observation holds, what it does to a
 * decision, how it is told, and how a verdict's observations parse.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  confirmPrompt, holds, measuredValue, measurementState, needsConfirmation, observationFeedback, observationKey, observationOutcome,
} from '../../src/observations.mjs'
import { validateStructured } from '../../src/structured.mjs'
import { verifierPrompt } from '../../src/brief.mjs'
import { readFileSync } from 'node:fs'

const proceed = { decision: 'verified', proceed: true, outcome: null, block: false, flags: [] }
const objection = { decision: 'objection', proceed: true, outcome: null, block: false, flags: ['objection'] }
const failing = { decision: 'verify-fail', proceed: false, outcome: 'verify-fail', block: false, flags: [] }

test('the number of a measurement is the first number on its last RATCHET-MEASURE line', () => {
  assert.equal(measuredValue('warming up\nRATCHET-MEASURE: 12 ms\nRATCHET-MEASURE: 5012.5 ms\ndone\n'), 5012.5)
  assert.equal(measuredValue('  RATCHET-MEASURE: -3e2'), -300)
  assert.equal(measuredValue('RATCHET-MEASURE: fast'), null)
  assert.equal(measuredValue('no line at all'), null)
  assert.equal(measuredValue(''), null)
})

test('a measurement is reproduced only when the supervisor\'s number is worse than the stated limit', () => {
  const above = { limit: 500, worse: 'above' }
  const below = { limit: 30, worse: 'below' }
  assert.equal(measurementState(5012, above), 'reproduced')
  assert.equal(measurementState(500, above), 'not-reproduced', 'at the limit is not worse')
  assert.equal(measurementState(20, below), 'reproduced')
  assert.equal(measurementState(45, below), 'not-reproduced')
  assert.equal(measurementState(5012, { limit: null, worse: null }), 'recorded', 'without a limit it is only recorded')
  assert.equal(measurementState(null, above), 'not-reproduced', 'no number printed shows nothing')
})

test('an observation holds when high and reproduced, or high and confirmed by a second reviewer', () => {
  assert.equal(holds({ severity: 'high', state: 'reproduced' }), true)
  assert.equal(holds({ severity: 'medium', state: 'reproduced' }), false)
  assert.equal(holds({ severity: 'high', state: 'recorded' }), false)
  assert.equal(holds({ severity: 'high', state: 'quoted', confirmed: true }), true)
  assert.equal(holds({ severity: 'high', state: 'seen', confirmed: false }), false)
  assert.equal(holds({ severity: 'high', state: 'seen', confirmed: null }), false, 'an undetermined second reviewer confirms nothing')
  assert.equal(holds({ severity: 'high', state: 'invalid', confirmed: true }), false)
  assert.equal(needsConfirmation({ severity: 'high', state: 'quoted' }), true)
  assert.equal(needsConfirmation({ severity: 'high', state: 'reproduced' }), false)
  assert.equal(needsConfirmation({ severity: 'low', state: 'seen' }), false)
})

test('the decision table of F6.3, row by row', () => {
  const at = (mode, consequence, held, round, deferFromRound = 2) => observationOutcome({ mode, consequence, held, round, deferFromRound })
  // Off and advise never change a decision.
  assert.deepEqual(at('off', proceed, 3, 1), { consequence: proceed, effect: 'none' })
  assert.deepEqual(at('advise', proceed, 3, 1), { consequence: proceed, effect: 'none' })
  // Block on high: nothing holds, or the review already holds the candidate back.
  assert.deepEqual(at('block-on-high', proceed, 0, 1), { consequence: proceed, effect: 'none' })
  assert.deepEqual(at('block-on-high', failing, 2, 1), { consequence: failing, effect: 'none' })
  // A holding observation fails the try below deferFromRound...
  assert.deepEqual(at('block-on-high', proceed, 1, 1), {
    consequence: { decision: 'observation', proceed: false, outcome: 'verify-fail', block: false, flags: [] }, effect: 'failed',
  })
  assert.equal(at('block-on-high', objection, 1, 1).consequence.decision, 'observation', 'also when the review only objected')
  // ...and defers from it on, keeping the flags it had.
  assert.deepEqual(at('block-on-high', proceed, 1, 2), { consequence: { ...proceed, decision: 'deferred', flags: ['deferred'] }, effect: 'deferred' })
  assert.deepEqual(at('block-on-high', objection, 1, 3).consequence.flags, ['objection', 'deferred'])
  assert.equal(at('block-on-high', proceed, 1, 1, 1).effect, 'deferred', 'deferFromRound 1: the first round already defers')
})

test('one follow-up key per observation, stable for the same observation', () => {
  const entry = { title: 'slow mask', statement: 'masking 128 KB takes 5 s', evidence: { kind: 'measurement', cmd: 'node b.mjs' } }
  const key = observationKey({ id: 'T7' }, entry)
  assert.match(key, /^observation:T7:[0-9a-f]{12}$/)
  assert.equal(observationKey({ id: 'T7' }, { ...entry }), key)
  assert.notEqual(observationKey({ id: 'T7' }, { ...entry, statement: 'other' }), key)
})

test('the next worker reads every observation whose evidence was found, in full; one with no evidence is not told', () => {
  const measured = {
    severity: 'high', title: 'slow mask', statement: 'Masking 128 KB of dashes takes 5 s.', state: 'reproduced', measured: 5012,
    evidence: { kind: 'measurement', cmd: 'node bench.mjs', files: { 'bench.mjs': "console.log('RATCHET-MEASURE: ' + 5012 + ' ms')\n" }, limit: 500, worse: 'above', unit: 'ms' },
  }
  const read = { severity: 'medium', title: '', statement: 'This deletes every file under work/.', state: 'quoted', quote: 'rmSync(root, { recursive: true })', evidence: { kind: 'reading', path: 'src/clean.mjs', from: 3, to: 3 } }
  const seen = { severity: 'high', title: 'cut label', statement: 'The count is cut off at 390 px.', state: 'seen', evidence: { kind: 'look', image: 'narrow.png', region: 'the counts' } }
  const missing = { severity: 'high', title: 'ghost', statement: 'A file that is not there.', state: 'invalid', evidence: { kind: 'reading', path: 'nope.mjs', from: 1, to: 2 } }
  const failed = observationFeedback([measured, read, seen, missing], { failed: true })
  assert.match(failed, /^verify-fail: an independent review observed a problem/)
  assert.match(failed, /\[high\] slow mask: Masking 128 KB of dashes takes 5 s\./)
  assert.match(failed, /`node bench\.mjs` printed RATCHET-MEASURE: 5012 ms \(the reviewer's limit: 500 ms, worse above it\)/)
  assert.match(failed, /The command's file bench\.mjs:/, 'its command and files are not held out')
  assert.match(failed, /In src\/clean\.mjs, lines 3 to 3:\n  ```\n  rmSync\(root/)
  assert.match(failed, /Seen in the screenshot narrow\.png: the counts/)
  assert.doesNotMatch(failed, /ghost/)
  assert.match(observationFeedback([seen], { failed: false }), /^The reviewer also observed \(not a hidden check/)
  assert.equal(observationFeedback([missing], { failed: true }), null)
})

test('the second reviewer is shown the statement and the evidence only', () => {
  const prompt = confirmPrompt({
    entry: { title: 'cut label', severity: 'high', statement: 'The count is cut off.', quote: 'x', evidence: { kind: 'look', image: 'n.png', region: 'top' } },
    image: '/io/look/n.png',
  })
  assert.match(prompt, /The count is cut off\./)
  assert.match(prompt, /The image: \/io\/look\/n\.png/)
  assert.match(prompt, /confirm\.json/)
  assert.doesNotMatch(prompt, /diff|acceptance statement/i)
})

test('observations parse leniently: a bad one is marked invalid, the verdict stays valid', () => {
  const verdict = validateStructured('verdict', {
    verdict: 'pass',
    observations: [
      { title: 'slow', statement: 'too slow', severity: 'high', evidence: { kind: 'measurement', cmd: 'node b.mjs', timeoutSec: 30, limit: 500, worse: 'above', unit: 'ms', files: { 'b.mjs': 'x' } } },
      { statement: 'x', severity: 'urgent', evidence: { kind: 'look', image: '../etc/passwd' } },
      { statement: 'read', severity: 'low', evidence: { kind: 'reading', path: '/abs', from: 5, to: 2 } },
      'not an object',
    ],
  })
  assert.equal(verdict.ok, true)
  const [slow, bad, read, junk] = verdict.value.observations
  assert.equal(slow.valid, true)
  assert.deepEqual(slow.evidence, { kind: 'measurement', cmd: 'node b.mjs', timeoutSec: 30, files: { 'b.mjs': 'x' }, limit: 500, worse: 'above', unit: 'ms' })
  assert.equal(bad.valid, false)
  assert.ok(bad.problems.some((p) => p.includes('severity')) && bad.problems.some((p) => p.includes('image')))
  assert.equal(read.valid, false)
  assert.equal(junk.valid, false)
})

test('a verdict without observations parses exactly as before, and the default prompt does not ask for them', () => {
  const plain = { verdict: 'fail', counterexamples: [{ acceptance: 0, cmd: 'node x.mjs', timeoutSec: 5 }], ambiguities: ['a'] }
  const read = validateStructured('verdict', plain, { acceptanceCount: 1 })
  assert.deepEqual(Object.keys(read.value), ['verdict', 'counterexamples', 'ambiguities'])
  const task = { title: 'T', goal: 'g', acceptance: ['a'], check: 'c' }
  assert.doesNotMatch(verifierPrompt({ task, diffFile: '/d' }), /observations|RATCHET-MEASURE|How it looks/)
  assert.match(verifierPrompt({ task, diffFile: '/d', observations: true }), /RATCHET-MEASURE:/)
  assert.match(verifierPrompt({ task, diffFile: '/d', look: ['/io/look/a.png'] }), /## How it looks[\s\S]*\/io\/look\/a\.png[\s\S]*ten seconds/)
})

test('with observations off and no look, the reviewer\'s prompt is byte for byte the one before FL-6', () => {
  // The fixture is the output of brief.mjs as it was on claude/flow before FL-6 (8909002), for this input.
  const task = { title: 'Implement mask', goal: 'mask(s) returns a string of asterisks as long as s', acceptance: ["mask('ab') returns '**'", 'mask keeps the length of its input'], check: 'node test/mask.check.mjs' }
  const before = readFileSync(new URL('../fixtures/verifier-prompt-default.md', import.meta.url), 'utf8')
  assert.equal(verifierPrompt({ task, diffFile: '/work/io/verifier/diff.patch', setup: 'npm ci', maxCounterexamples: 5 }), before)
  assert.equal(verifierPrompt({ task, diffFile: '/work/io/verifier/diff.patch', setup: 'npm ci', maxCounterexamples: 5, observations: false, look: [] }), before)
})

test('the second reviewer\'s answer is a boolean', () => {
  assert.deepEqual(validateStructured('confirm', { agrees: true, reason: 'plainly cut' }).value, { agrees: true, reason: 'plainly cut' })
  assert.equal(validateStructured('confirm', { agrees: 'yes' }).ok, false)
})
