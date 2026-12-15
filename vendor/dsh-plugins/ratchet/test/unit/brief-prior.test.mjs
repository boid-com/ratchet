// RR-26: a task's third try reads what the first two were told, and can look up their code.
import assert from 'node:assert/strict'
import { after, test as runTest } from 'node:test'
import { PRIOR_ATTEMPTS_HEADING, digestAttempt, priorAttemptsFile, priorAttemptsText, summarizeDiff, workerBrief } from '../../src/brief.mjs'
import { newAttemptRecord, withAttempt } from '../../src/ledger.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'

after(cleanup)

const collected = []
const test = (name, fn) => collected.push([name, fn])
const has = (text, needle, what = 'the text') => assert.ok(text.includes(needle), `${what} should contain ${JSON.stringify(needle)}`)

const PATCH = ['diff --git a/src/a.js b/src/a.js', '--- a/src/a.js', '+++ b/src/a.js', '@@ -1,2 +1,3 @@', ' ctx', '+added', '+added two', '-gone'].join('\n')

test('summarizeDiff counts the files, the added lines and the removed lines of a patch', () => {
  assert.deepEqual(summarizeDiff(PATCH), { files: 1, added: 2, removed: 1 })
  assert.deepEqual(summarizeDiff(''), { files: 0, added: 0, removed: 0 })
})

test('one attempt is one line: its number, how it ended, what it was told, and the size of its change', () => {
  const attempt = { ...newAttemptRecord({ n: 4, tier: 0, runner: 'w', startedAt: '2026-12-01T00:00:00Z' }), outcome: 'verify-fail', claimedDone: true, feedback: 'the arcs are flat lines: every coin sits at y 1.1. The apex must be above both ends.' }
  assert.equal(digestAttempt(attempt, PATCH), 'Attempt 4, verify-fail (1 files, +2/-1): the arcs are flat lines: every coin sits at y 1.1')
  assert.equal(digestAttempt({ n: 1, outcome: null, claimedDone: false, feedback: null }, ''), 'Attempt 1, reported: it left no finding')
})

test('the section names the file the worker reads when it is about to repeat an attempt', () => {
  const text = priorAttemptsText(['Attempt 1, verify-fail: the arcs are flat lines', 'Attempt 2, gate-fail: the check timed out'], { path: '/io/previous-attempts.md' })
  has(text, `## ${PRIOR_ATTEMPTS_HEADING}`)
  has(text, 'Attempt 1, verify-fail: the arcs are flat lines')
  has(text, 'Attempt 2, gate-fail: the check timed out')
  has(text, '/io/previous-attempts.md')
  assert.ok(text.indexOf('Attempt 1,') < text.indexOf('Attempt 2,'), 'the attempts are oldest first')
  // Without a file (no diffs kept) the section says nothing about one.
  assert.ok(!priorAttemptsText(['Attempt 1, gate-fail: nothing ran']).includes('previous-attempts.md'))
})

test('the file keeps the newest attempts whole when the budget cuts the older ones', () => {
  const big = 'x'.repeat(4000)
  const file = priorAttemptsFile([{ digest: 'Attempt 1, verify-fail: old finding', diff: big }, { digest: 'Attempt 2, verify-fail: newer finding', diff: big }], { maxChars: 5000 })
  has(file, 'Attempt 1, verify-fail: old finding')
  has(file, 'Attempt 2, verify-fail: newer finding')
  has(file, 'the rest of this attempt\'s change')
  assert.ok(file.length < 5400, `the file stays near its budget: ${file.length}`)
})

test('the brief carries the section with the feedback, and on its own when the last try left no finding', async () => {
  const project = await makeProject()
  const { ctx } = project
  const prior = priorAttemptsText(['Attempt 1, verify-fail: PRIOR-DIGEST-TOKEN the arcs are flat lines'], { path: '/io/previous-attempts.md' })
  const withFeedback = workerBrief(ctx, { task: withAttempt(project.task({ id: 'A' }), { ...newAttemptRecord({ n: 1, tier: 0, runner: 'w', startedAt: ctx.clock.iso() }), outcome: 'verify-fail', feedback: 'LAST-ATTEMPT-TOKEN the arcs are flat lines' }), prior })
  has(withFeedback, 'LAST-ATTEMPT-TOKEN')
  has(withFeedback, 'PRIOR-DIGEST-TOKEN')
  // The feedback section comes first; the older attempts follow it.
  assert.ok(withFeedback.indexOf('LAST-ATTEMPT-TOKEN') < withFeedback.indexOf('PRIOR-DIGEST-TOKEN'), 'the feedback precedes the earlier attempts')
  const infra = workerBrief(ctx, { task: withAttempt(project.task({ id: 'B' }), { ...newAttemptRecord({ n: 1, tier: 0, runner: 'w', startedAt: ctx.clock.iso() }), outcome: 'infra', cause: 'runner', feedback: null }), prior })
  has(infra, 'PRIOR-DIGEST-TOKEN', 'a brief after an infra try still names the earlier attempts')
  const first = workerBrief(ctx, { task: project.task({ id: 'C' }) })
  assert.ok(!first.includes(PRIOR_ATTEMPTS_HEADING), 'a first attempt has no section about earlier ones')
})

for (const [name, fn] of collected) runTest(name, fn)
