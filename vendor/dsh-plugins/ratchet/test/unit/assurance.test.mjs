/**
 * Assurance (FLOW.md F5): the derivation table over every combination of what the ledger holds about a
 * task, and the sentence the digest and the progress report use.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { ASSURANCE_LEVELS, NOT_REVIEWED_FLAGS, assuranceCounts, assuranceOf, assuranceSentence } from '../../src/assurance.mjs'

/** A task record with only the fields assurance reads. */
function task({ status = 'accepted', flags = [], decision = 'verified', claimedDone = true, acked = false, accepted = status === 'accepted' || status === 'merged' } = {}) {
  return {
    id: 'T1',
    status,
    flags,
    accepted: accepted ? { commit: 'c', tree: 't', base: 'b', at: '2026-11-19T00:00:00.000Z', receipt: 'evidence/T1/1/receipt.json' } : null,
    review: acked ? { ackedAt: '2026-11-19T01:00:00.000Z' } : null,
    attempts: [{ n: 1, claimedDone, outcome: accepted ? 'accepted' : 'verify-fail', verification: decision === null ? undefined : { decision } }],
  }
}

describe('F5 the derivation table', () => {
  // Every combination that exists in a ledger: status, the review's decision, the flags that qualify it,
  // self-graded, a person's acknowledgement, the client's acceptance.
  const decisions = ['verified', 'deferred', 'objection', 'undetermined', 'off', 'unsampled', null]
  const flagSets = [[], ['unverified'], ['objection'], ['deferred'], ['not-looked-at'], ['self-graded'], ['self-graded', 'unverified'], ['flaky'], ['tamper']]

  test('accepted or merged work: checked, reviewed only on a clean "verified", seen with a person; self-graded is the worker\'s word', () => {
    let rows = 0
    for (const status of ['accepted', 'merged']) {
      for (const decision of decisions) {
        for (const flags of flagSets) {
          for (const acked of [false, true]) {
            for (const elementAccepted of [false, true]) {
              rows += 1
              const { level, basis, gaps } = assuranceOf(task({ status, flags, decision, acked }), { elementAccepted })
              const selfGraded = flags.includes('self-graded')
              // NX-10: a decision recorded on the accepted try decides, not a flag another try left; without the task's
              // follow-ups at hand a `deferred` flag still counts. An older try without a decision: the flags alone.
              const clean = decision === null
                ? !flags.some((flag) => ['unverified', 'objection', 'deferred', 'not-looked-at'].includes(flag))
                : decision === 'verified' && !flags.includes('deferred')
              const expected = acked || elementAccepted ? 'seen' : selfGraded ? 'claimed' : clean ? 'reviewed' : 'checked'
              assert.equal(level, expected, JSON.stringify({ status, decision, flags, acked, elementAccepted }))
              assert.ok(basis.length > 0)
              if (level !== 'seen') assert.ok(gaps.includes('no person has acknowledged it'))
              if (selfGraded) assert.ok(gaps.some((gap) => /not protected/.test(gap)))
              if (!selfGraded && !clean) assert.ok(gaps.some((gap) => gap !== 'no person has acknowledged it'), 'what is missing for a review is said')
            }
          }
        }
      }
    }
    assert.equal(rows, 2 * decisions.length * flagSets.length * 4)
  })

  test('work not accepted: claimed when the last try reported done, none otherwise; nothing else counts', () => {
    for (const status of ['proposed', 'ready', 'running', 'gated', 'blocked', 'failed', 'rejected', 'superseded']) {
      for (const claimedDone of [false, true]) {
        for (const acked of [false, true]) {
          const { level } = assuranceOf(task({ status, claimedDone, acked, accepted: false }), { elementAccepted: acked })
          assert.equal(level, claimedDone && !['rejected', 'superseded'].includes(status) ? 'claimed' : 'none', JSON.stringify({ status, claimedDone, acked }))
        }
      }
    }
    assert.equal(assuranceOf({ id: 'T', status: 'ready', flags: [], accepted: null, review: null, attempts: [] }).level, 'none')
  })

  test('the full suite not yet run on it (FL-11, batched suite): at most checked, and said', () => {
    for (const [given, expected] of [[{}, 'checked'], [{ acked: true }, 'checked'], [{ decision: 'off', flags: ['unverified'] }, 'checked'], [{ flags: ['self-graded'] }, 'claimed']]) {
      const { level, gaps } = assuranceOf(task(given), { suitePending: true })
      assert.equal(level, expected, JSON.stringify(given))
      assert.equal(gaps[0], 'the full suite has not run on it yet')
    }
    // Reviewed and seen work keeps its level once the suite has passed on it.
    assert.equal(assuranceOf(task({ acked: true }), { suitePending: false }).level, 'seen')
  })

  test('NX-10: the accepted try\'s own review decides, not a flag an earlier try left (a running project: T0044, objection on try 4, try 5 verified)', () => {
    // FL-5 let a flag from any try lower the level; T0044 then read checked though its accepted work was reviewed cleanly.
    const stale = task({ decision: 'verified', flags: ['objection', 'tamper'] })
    assert.equal(assuranceOf(stale).level, 'reviewed')
    // What the accepted try's own review said still counts.
    assert.equal(assuranceOf(task({ decision: 'objection', flags: ['objection'] })).level, 'checked')
    const unlooked = { ...task(), attempts: [{ n: 1, claimedDone: true, outcome: 'accepted', verification: { decision: 'verified' }, look: { images: [], looked: false, state: 'ok' } }] }
    const { level, gaps } = assuranceOf(unlooked)
    assert.equal(level, 'checked', 'its look was not looked at, flag or none')
    assert.ok(gaps.includes(NOT_REVIEWED_FLAGS['not-looked-at']))
  })

  test('NX-10: a reviewer finding is open while a follow-up of the task is unfinished, and closed once every one is done', () => {
    const followUp = (status) => ({ id: 'F1', status, origin: 'verifier', deps: ['T1'], finding: { kind: 'deferred', key: 'deferred:T1:aaaaaaaaaaaa', paths: [] } })
    // A hidden check split off before the accepted try (a blocked report): the task carries `deferred`, its accepted try was verified.
    const split = task({ decision: 'verified', flags: ['deferred'] })
    const open = assuranceOf(split, { followUps: [followUp('ready')] })
    assert.equal(open.level, 'checked')
    assert.ok(open.gaps.includes(NOT_REVIEWED_FLAGS.deferred))
    assert.equal(assuranceOf(split, { followUps: [followUp('accepted')] }).level, 'reviewed', 'not checked for ever')
    assert.equal(assuranceOf(split, { followUps: [followUp('failed')] }).level, 'checked', 'a follow-up that ended undone did not close the finding')
    // The accepted try's own review deferred a finding: the same, once its follow-up is done.
    const deferred = task({ decision: 'deferred', flags: ['deferred'] })
    assert.equal(assuranceOf(deferred, { followUps: [followUp('ready')] }).level, 'checked')
    assert.equal(assuranceOf(deferred, { followUps: [followUp('merged')] }).level, 'reviewed')
    // The counts read the follow-ups from the ledger they are given.
    const ledger = [{ ...split, id: 'T1' }, { ...followUp('accepted'), flags: [], accepted: { commit: 'c' }, attempts: [{ n: 1, outcome: 'accepted', verification: { decision: 'verified' } }] }]
    assert.deepEqual(assuranceCounts(ledger).counts.reviewed, 2)
    assert.deepEqual(assuranceCounts([{ ...split, id: 'T1' }, { ...followUp('ready'), flags: [], accepted: null, attempts: [] }]).checkedOnly, ['T1'])
  })

  test('a multi-parent finding is indexed once and affects only its own parents', () => {
    const tasks = Array.from({ length: 200 }, (_, i) => ({ ...task(), id: 'T' + i }))
    let reads = 0
    tasks.push({
      id: 'review', origin: 'verifier', status: 'ready', finding: { kind: 'observation' },
      get deps() { reads += 1; return ['T4', 'T100'] },
    })
    tasks.push({ id: 'other', origin: 'planner', status: 'ready', deps: ['T5'], finding: { kind: 'observation' } })
    const result = assuranceCounts(tasks)
    assert.deepEqual(result.checkedOnly, ['T4', 'T100'])
    assert.equal(result.counts.reviewed, 198)
    assert.equal(reads, 1, 'follow-up work must grow with findings, not with finished tasks times findings')
  })

  test('the flags that keep work from reviewed are published for other packages (FL-6 adds not-looked-at)', () => {
    assert.deepEqual(Object.keys(NOT_REVIEWED_FLAGS), ['unverified', 'objection', 'deferred', 'not-looked-at'])
    assert.ok(Object.isFrozen(NOT_REVIEWED_FLAGS))
  })

  test('an older record without flags, review or attempts reads as checked', () => {
    assert.equal(assuranceOf({ id: 'T', status: 'merged', accepted: { commit: 'c' } }).level, 'checked')
  })

  test('counts, the ids only checked, and the sentence', () => {
    const tasks = [
      { ...task({ acked: true }), id: 'A' },
      { ...task(), id: 'B' },
      { ...task({ decision: 'off', flags: ['unverified'] }), id: 'C' },
      { ...task({ flags: ['self-graded'] }), id: 'D' },
      { ...task({ status: 'ready', accepted: false }), id: 'E' },
    ]
    const summary = assuranceCounts(tasks)
    assert.deepEqual(summary, { done: 4, counts: { none: 0, claimed: 1, checked: 1, reviewed: 1, seen: 1 }, checkedOnly: ['C'], claimedOnly: ['D'] })
    assert.equal(assuranceSentence(summary), "4 done: 1 seen, 1 reviewed, 1 checked only, 1 on the worker's word (self-graded)")
    assert.equal(assuranceSentence(assuranceCounts([])), 'nothing done yet')
    assert.deepEqual(ASSURANCE_LEVELS, ['none', 'claimed', 'checked', 'reviewed', 'seen'])
  })
})
