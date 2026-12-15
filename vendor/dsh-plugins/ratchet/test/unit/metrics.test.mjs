import assert from 'node:assert/strict'
import { after, describe, test } from 'node:test'
import { WINDOW_HOURS, computeMetrics, lineMetrics, metricsHeadline, metricsLines, ratio, reviewQueueHealth, showNumber, windowCounts } from '../../src/metrics.mjs'
import { loadState } from '../../src/state.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'

after(() => cleanup())

const NOW = Date.parse('2026-11-14T12:00:00.000Z')
const iso = (msAgo) => new Date(NOW - msAgo).toISOString()
const HOUR = 3_600_000

/** An attempt record with the fields the metrics read. */
function attempt(n, over = {}) {
  return { n, tier: 0, runner: 'w', startedAt: iso(HOUR), endedAt: iso(HOUR - 60_000), ended: 'normal', killReason: null, claimedDone: true, outcome: 'accepted', cause: null, ...over }
}

/** A task record with the fields the metrics read. */
function task(id, attempts, over = {}) {
  return { id, title: id, status: 'ready', flags: [], attempts, accepted: null, ...over }
}

const event = (type, fields = {}, msAgo = HOUR) => ({ ts: iso(msAgo), seq: 1, type, ...fields })

describe('operator review queue health', () => {
  test('measures pending age and recent acknowledgments without counting invalid timestamps', () => {
    const tasks = [
      task('A', [], { status: 'accepted', accepted: { at: iso(3 * HOUR) } }),
      task('B', [], { status: 'accepted', accepted: { at: iso(HOUR) } }),
      task('C', [], { status: 'accepted', accepted: null }),
      task('D', [], { status: 'accepted', accepted: { at: iso(-HOUR) } }),
      task('E', [], { status: 'merged', review: { ackedAt: iso(2 * HOUR) } }),
      task('F', [], { status: 'merged', review: { ackedAt: iso(25 * HOUR) } }),
      task('G', [], { status: 'merged', review: { ackedAt: 'invalid' } }),
    ]
    const events = [
      event('human.action', { action: 'review.ack', taskIds: ['E', 'F', 'F'] }, 2 * HOUR),
      event('human.action', { action: 'review.ack', taskIds: ['A'] }, 25 * HOUR),
      event('human.action', { action: 'review.ack', taskIds: ['B'] }, -HOUR),
      event('human.action', { action: 'other', taskIds: ['C'] }, HOUR),
    ]
    assert.deepEqual(reviewQueueHealth(tasks, events, NOW), {
      oldestAcceptedAt: iso(3 * HOUR), oldestAgeSeconds: 10800, undatedAccepted: 2,
      reviewedLast24Hours: 2, lastReviewedAt: iso(2 * HOUR),
    })
  })

  test('empty or legacy ledgers have explicit unknown dates', () => {
    assert.deepEqual(reviewQueueHealth([], [], NOW), {
      oldestAcceptedAt: null, oldestAgeSeconds: null, undatedAccepted: 0,
      reviewedLast24Hours: 0, lastReviewedAt: null,
    })
  })
})

describe('metrics: ratio (section 10)', () => {
  test('a ratio whose denominator is 0 is null, never 0 or NaN', () => {
    assert.equal(ratio(0, 0), null)
    assert.equal(ratio(3, 0), null)
  })

  test('other ratios are plain quotients, rounded to four decimals', () => {
    assert.equal(ratio(1, 2), 0.5)
    assert.equal(ratio(1, 4), 0.25)
    assert.equal(ratio(3, 4), 0.75)
    assert.equal(ratio(1, 3), 0.3333)
    assert.equal(ratio(0, 5), 0)
  })

  test('showNumber prints n/a for null and at most two decimals', () => {
    assert.equal(showNumber(null), 'n/a')
    assert.equal(showNumber(4), '4')
    assert.equal(showNumber(0.3333), '0.33')
  })
})

describe('metrics: windowCounts (section 10)', () => {
  test('an empty project has zero counts and null ratios', () => {
    const m = windowCounts({ tasks: [], events: [] })
    assert.equal(m.attempts, 0)
    assert.equal(m.accepted, 0)
    for (const name of ['falseDoneRate', 'acceptRate', 'wastedRunRate', 'secondsPerAccepted']) assert.equal(m[name], null, name)
    assert.equal(m.tamperEvents, 0)
    assert.equal(m.scopeViolations, 0)
    assert.equal(m.tooLarge, 0)
    assert.equal(m.unsupportedFindings, 0)
    // `trespass` is a kill reason of section 9.4 since the trespass monitor (docs/review/trespass-notes.md).
    assert.deepEqual(m.kills, { loop: 0, 'error-loop': 0, stall: 0, silence: 0, timeout: 0, halt: 0, trespass: 0, cancel: 0 })
    assert.deepEqual(m.verifier.counterexamples, { reproduced: 0, invalid: 0, notReproduced: 0, undetermined: 0 })
  })

  test('falseDoneRate: claimedDone with an outcome other than accepted, verify-held or integration-conflict, over claimedDone', () => {
    const tasks = [task('A', [
      attempt(1, { outcome: 'no-change' }), // false claim
      attempt(2, { outcome: 'gate-fail' }), // false claim
      attempt(3, { outcome: 'verify-held' }), // honoured
      attempt(4, { outcome: 'integration-conflict' }), // honoured
      attempt(5, { outcome: 'accepted' }), // honoured
      attempt(6, { outcome: 'blocked-report', claimedDone: false }), // no claim
      attempt(7, { outcome: 'verify-fail' }), // false claim
    ])]
    const m = windowCounts({ tasks, events: [] })
    assert.equal(m.attempts, 7)
    assert.equal(m.falseDoneRate, 0.5)
  })

  test('acceptRate: accepted attempts over attempts in which a worker ran', () => {
    const tasks = [task('A', [
      attempt(1, { outcome: 'accepted' }),
      attempt(2, { outcome: 'gate-fail' }),
      attempt(3, { outcome: 'satisfied', ended: null, claimedDone: false }), // no worker ran
      attempt(4, { outcome: 'crashed', ended: null, claimedDone: false }), // no worker ran
      attempt(5, { outcome: 'no-change' }),
      attempt(6, { outcome: 'no-change', ended: 'abnormal', claimedDone: false }),
    ])]
    const m = windowCounts({ tasks, events: [] })
    assert.equal(m.attempts, 6)
    assert.equal(m.acceptRate, 0.25)
  })

  test('wastedRunRate: no-change, or killed with a done gate that did not pass (from the journal)', () => {
    const tasks = [task('A', [
      attempt(1, { outcome: 'no-change' }), // wasted
      attempt(2, { outcome: 'gate-fail', ended: 'killed', killReason: 'loop', claimedDone: false }), // wasted: gate did not pass
      attempt(3, { outcome: 'verify-fail', ended: 'killed', killReason: 'stall', claimedDone: false }), // gate passed: not wasted
      attempt(4, { outcome: 'verify-fail', ended: 'killed', killReason: 'stall', claimedDone: false }), // the done gate itself said verify-fail: wasted
      attempt(5, { outcome: 'accepted' }), // not wasted
      attempt(6, { outcome: 'no-change', ended: 'killed', killReason: 'loop', claimedDone: false }), // counted once
      attempt(7, { outcome: 'infra', ended: 'killed', killReason: 'timeout', claimedDone: false }), // nothing in the journal: not after a passing gate
      attempt(8, { outcome: 'gate-fail' }), // ran to its end and failed: not "wasted" by this definition
    ])]
    const events = [
      event('gate.result', { taskId: 'A', attempt: 2, result: 'gate-fail', tree: 't' }),
      event('gate.result', { taskId: 'A', attempt: 3, result: 'pass', tree: 't' }),
      event('gate.result', { taskId: 'A', attempt: 4, result: 'verify-fail', tree: 't' }),
      event('gate.result', { taskId: 'A', attempt: 5, result: 'pass', tree: 't' }),
      // The re-gate of a replayed candidate is not the done gate.
      event('gate.result', { taskId: 'A', attempt: 3, result: 'gate-fail', tree: 't', replay: true }),
    ]
    const m = windowCounts({ tasks, events })
    assert.equal(m.wastedRunRate, 0.625) // attempts 1, 2, 4, 6, 7 of 8
  })

  test('a killed attempt without a journaled gate result is judged by its outcome', () => {
    const tasks = [task('A', [
      attempt(1, { outcome: 'accepted', ended: 'killed', killReason: 'silence', claimedDone: false }),
      attempt(2, { outcome: 'not-improved', ended: 'killed', killReason: 'silence', claimedDone: false }),
      attempt(3, { outcome: 'scope-violation', ended: 'killed', killReason: 'silence', claimedDone: false }),
    ])]
    assert.equal(windowCounts({ tasks, events: [] }).wastedRunRate, 0.3333)
  })

  test('kills are counted by reason; scope violations and too-large attempts are counted', () => {
    const tasks = [task('A', [
      attempt(1, { outcome: 'no-change', ended: 'killed', killReason: 'loop' }),
      attempt(2, { outcome: 'no-change', ended: 'killed', killReason: 'loop' }),
      attempt(3, { outcome: 'aborted', ended: 'killed', killReason: 'halt' }),
      attempt(4, { outcome: 'scope-violation' }),
      attempt(5, { outcome: 'too-large' }),
      attempt(6, { outcome: 'too-large' }),
    ])]
    const m = windowCounts({ tasks, events: [] })
    assert.equal(m.kills.loop, 2)
    assert.equal(m.kills.halt, 1)
    assert.equal(m.kills.stall, 0)
    assert.equal(m.scopeViolations, 1)
    assert.equal(m.tooLarge, 2)
  })

  test('trespass kills: a worker attempt counts from its record, a verifier, planner or auditor run (or the infra probe) from its journal event', () => {
    const tasks = [task('A', [
      attempt(1, { outcome: 'trespass', ended: 'killed', killReason: 'trespass', claimedDone: false }),
      attempt(2, { outcome: 'gate-fail' }),
    ])]
    const events = [
      // The worker attempt's own event is not counted twice.
      event('trespass', { role: 'worker', runner: 'w', taskId: 'A', attempt: 1, patterns: [{ label: 'heldout', text: 'heldout' }], detail: 'bash named "heldout"' }),
      event('trespass', { role: 'verifier', runner: 'v', taskId: 'A', attempt: 2, patterns: [], detail: 'read named the state directory (/x/.ratchet)' }),
      event('trespass', { role: 'auditor', runner: 'a', taskId: null, attempt: null, patterns: [], detail: 'bash named "/.ratchet"' }),
      event('trespass', { role: 'worker', runner: 'w', taskId: 'PROBE', attempt: 0, patterns: [], detail: 'bash named "heldout"' }),
      event('trespass', { role: 'planner', runner: 'p', taskId: null, attempt: null, patterns: [], detail: 'x' }, 30 * HOUR),
    ]
    const all = windowCounts({ tasks, events })
    assert.equal(all.kills.trespass, 5, '1 worker attempt + verifier + auditor + probe + planner')
    const recent = windowCounts({ tasks, events, since: NOW - WINDOW_HOURS * HOUR })
    assert.equal(recent.kills.trespass, 4, 'the planner run lies outside the last 24 hours')
    assert.equal(all.wastedRunRate, 0.5, 'a trespass run is a killed run whose gate never passed')
    const lines = (window) => ({ ...window, churnRatio: null, netLinesPerAccepted: null })
    const shaped = {
      window: { hours: WINDOW_HOURS }, allTime: lines(all), last24h: lines(recent), ticksSinceAccept: 0,
      humanQueue: { awaitingReview: 0, openEscalations: 0 }, frontier: { day: '2026-11-14', calls: 0, usd: 0 },
    }
    assert.ok(metricsLines(shaped).some((line) => line.startsWith('- kills: ') && line.includes('trespass 5') && line.includes('trespass 4')))
  })

  test('tamperEvents counts gate.tamper events; all time is never below the number of tasks flagged tamper', () => {
    const tasks = [task('A', [attempt(1)], { flags: ['tamper'] }), task('B', [attempt(1)], { flags: ['tamper'] }), task('C', [attempt(1)])]
    const one = [event('gate.tamper', { taskId: 'A', attempt: 1, paths: ['test/x'] })]
    assert.equal(windowCounts({ tasks, events: one }).tamperEvents, 2, 'the journal lost an event to rotation; the flags remain')
    const three = [1, 2, 3].map((n) => event('gate.tamper', { taskId: 'A', attempt: n, paths: ['test/x'] }))
    assert.equal(windowCounts({ tasks, events: three }).tamperEvents, 3)
    assert.equal(windowCounts({ tasks, events: one, since: NOW - 24 * HOUR }).tamperEvents, 1, 'a window counts journal events only')
  })

  test('verifier: verdicts by decision, counterexample classes and objections come from verify.result events', () => {
    const events = [
      event('verify.result', { taskId: 'A', attempt: 1, decision: 'verified', reproduced: 0, invalid: 0, notReproduced: 0, undetermined: 0, ran: true }),
      event('verify.result', { taskId: 'A', attempt: 2, decision: 'verify-fail', reproduced: 2, invalid: 1, notReproduced: 0, undetermined: 0, ran: true }),
      event('verify.result', { taskId: 'B', attempt: 1, decision: 'objection', reproduced: 0, invalid: 1, notReproduced: 2, undetermined: 0, ran: true }),
      event('verify.result', { taskId: 'C', attempt: 1, decision: 'undetermined', reproduced: 0, invalid: 0, notReproduced: 0, undetermined: 1, ran: true }),
      // Verification that could not run returned no verdict.
      event('verify.result', { taskId: 'D', attempt: 1, decision: 'undetermined', reproduced: 0, invalid: 0, notReproduced: 0, undetermined: 0, ran: false }),
    ]
    const { verifier } = windowCounts({ tasks: [], events })
    assert.deepEqual(verifier.verdicts, { verified: 1, 'verify-fail': 1, objection: 1, undetermined: 1 })
    assert.equal(verifier.unavailable, 1)
    assert.deepEqual(verifier.counterexamples, { reproduced: 2, invalid: 2, notReproduced: 2, undetermined: 1 })
    assert.equal(verifier.objections, 1)
  })

  test('unsupportedFindings sums what the audits discarded', () => {
    const events = [
      event('audit.result', { n: 1, result: 'continue', unsupportedFindings: 2 }),
      event('audit.result', { n: 2, result: 'undetermined', unsupportedFindings: 0 }),
      event('audit.result', { n: 3, result: 'replan', unsupportedFindings: 3 }),
    ]
    assert.equal(windowCounts({ tasks: [], events }).unsupportedFindings, 5)
  })

  test('secondsPerAccepted: worker run time from attempt.end.ms over accepted tasks; null without an accepted task', () => {
    const tasks = [
      task('A', [attempt(1, { outcome: 'no-change' }), attempt(2)], { status: 'accepted', accepted: { commit: 'c', base: 'b', at: iso(HOUR) } }),
      task('B', [attempt(1, { outcome: 'gate-fail' })]),
    ]
    const events = [
      event('attempt.end', { taskId: 'A', attempt: 1, outcome: 'no-change', ended: 'normal', claimedDone: true, ms: 4000 }),
      event('attempt.end', { taskId: 'A', attempt: 2, outcome: 'verify-held', ended: 'normal', claimedDone: true, ms: 6000 }),
      // A late verification's second attempt.end carries no run time.
      event('attempt.end', { taskId: 'A', attempt: 2, outcome: 'accepted', ended: 'normal', claimedDone: true, resumed: true }),
      event('attempt.end', { taskId: 'B', attempt: 1, outcome: 'gate-fail', ended: 'normal', claimedDone: true, ms: 2500 }),
    ]
    const m = windowCounts({ tasks, events })
    assert.equal(m.accepted, 1)
    assert.equal(m.secondsPerAccepted, 12.5)
    assert.equal(windowCounts({ tasks: [task('B', [attempt(1, { outcome: 'gate-fail' })])], events }).secondsPerAccepted, null)
  })

  test('an attempt whose attempt.end was rotated away is timed from the ledger', () => {
    const tasks = [task('A', [attempt(1, { startedAt: iso(10 * 60_000), endedAt: iso(8 * 60_000) })], { accepted: { commit: 'c', base: 'b', at: iso(HOUR) } })]
    assert.equal(windowCounts({ tasks, events: [] }).secondsPerAccepted, 120)
  })

  test('a window counts only what ended, was accepted or was journaled inside it', () => {
    const old = 3 * 24 * HOUR
    const tasks = [
      task('OLD', [attempt(1, { outcome: 'no-change', startedAt: iso(old + HOUR), endedAt: iso(old) })], { accepted: { commit: 'c', base: 'b', at: iso(old) } }),
      task('NEW', [attempt(1)], { accepted: { commit: 'c', base: 'b', at: iso(HOUR) } }),
    ]
    const events = [
      event('audit.result', { n: 1, result: 'continue', unsupportedFindings: 4 }, old),
      event('audit.result', { n: 2, result: 'continue', unsupportedFindings: 1 }, HOUR),
    ]
    const all = windowCounts({ tasks, events })
    const day = windowCounts({ tasks, events, since: NOW - 24 * HOUR })
    assert.equal(all.attempts, 2)
    assert.equal(day.attempts, 1)
    assert.equal(all.accepted, 2)
    assert.equal(day.accepted, 1)
    assert.equal(all.falseDoneRate, 0.5)
    assert.equal(day.falseDoneRate, 0)
    assert.equal(all.unsupportedFindings, 5)
    assert.equal(day.unsupportedFindings, 1)
  })

  test('an attempt that has not ended is placed by its start', () => {
    const tasks = [task('A', [attempt(1, { endedAt: null, startedAt: iso(HOUR), outcome: 'crashed', ended: null, claimedDone: false })])]
    assert.equal(windowCounts({ tasks, events: [], since: NOW - 24 * HOUR }).attempts, 1)
  })
})

describe('metrics: lines and the whole document (sections 10 and 9.5)', () => {
  /** A commit on top of `base` that sets `files`, as an accepted task would leave it. */
  async function change(ctx, base, files) {
    const { commit } = await ctx.git.buildCommit({ base, parents: [base], files, message: 'change' })
    return commit
  }
  const lines = (n, word) => `${Array.from({ length: n }, (_, i) => `${word} ${i}`).join('\n')}\n`
  const accepted = (id, base, commit, at) => task(id, [attempt(1, { endedAt: at })], { status: 'accepted', accepted: { commit, base, at, tree: null, receipt: `evidence/${id}/1/gate.json` } })

  test('churnRatio is 0 when every accepted line survives, and netLinesPerAccepted is the net growth per task', async () => {
    const { ctx, head } = await makeProject()
    const one = await change(ctx, head, { 'src/a.txt': lines(10, 'a') })
    const two = await change(ctx, one, { 'src/b.txt': lines(6, 'b') })
    const at = new Date().toISOString()
    const tasks = [accepted('A', head, one, at), accepted('B', one, two, at)]
    const m = await lineMetrics(ctx, { tasks, tip: two })
    assert.equal(m.churnRatio, 0)
    assert.equal(m.netLinesPerAccepted, 8)
  })

  test('churnRatio is 1 when accepted work undoes accepted work', async () => {
    const { ctx, head } = await makeProject()
    const one = await change(ctx, head, { 'src/a.txt': lines(10, 'a') })
    const { commit: two } = await ctx.git.buildCommit({ base: one, parents: [one], remove: ['src/a.txt'], message: 'undo' })
    const at = new Date().toISOString()
    const m = await lineMetrics(ctx, { tasks: [accepted('A', head, one, at), accepted('B', one, two, at)], tip: two })
    assert.equal(m.churnRatio, 1)
    assert.equal(m.netLinesPerAccepted, 0)
  })

  test('partly undone work gives a ratio in between (1 - net / gross)', async () => {
    const { ctx, head } = await makeProject()
    const one = await change(ctx, head, { 'src/a.txt': lines(10, 'a') }) // +10
    const two = await change(ctx, one, { 'src/a.txt': lines(5, 'a') }) // -5
    const at = new Date().toISOString()
    const m = await lineMetrics(ctx, { tasks: [accepted('A', head, one, at), accepted('B', one, two, at)], tip: two })
    // gross = 10 + 5, net = 5 added lines between the start and the end.
    assert.equal(m.churnRatio, 0.6667)
    assert.equal(m.netLinesPerAccepted, 2.5)
  })

  test('the window starts at the base of the first task accepted in it', async () => {
    const { ctx, head } = await makeProject()
    const one = await change(ctx, head, { 'src/a.txt': lines(10, 'a') })
    const two = await change(ctx, one, { 'src/b.txt': lines(4, 'b') })
    const old = new Date(Date.now() - 3 * 24 * HOUR).toISOString()
    const recent = new Date(Date.now() - HOUR).toISOString()
    const tasks = [accepted('A', head, one, old), accepted('B', one, two, recent)]
    const day = await lineMetrics(ctx, { tasks, tip: two, since: Date.now() - 24 * HOUR })
    assert.equal(day.netLinesPerAccepted, 4)
    assert.equal(day.churnRatio, 0)
    const all = await lineMetrics(ctx, { tasks, tip: two })
    assert.equal(all.netLinesPerAccepted, 7)
  })

  test('both line metrics are null with no accepted task, and when a commit cannot be read', async () => {
    const { ctx, head } = await makeProject()
    assert.deepEqual(await lineMetrics(ctx, { tasks: [], tip: head }), { churnRatio: null, netLinesPerAccepted: null })
    const gone = '0123456789abcdef0123456789abcdef01234567'
    const at = new Date().toISOString()
    assert.deepEqual(await lineMetrics(ctx, { tasks: [accepted('A', head, gone, at)], tip: head }), { churnRatio: null, netLinesPerAccepted: null })
    assert.deepEqual(await lineMetrics(ctx, { tasks: [accepted('A', head, head, at)], tip: null }), { churnRatio: null, netLinesPerAccepted: null })
  })

  test('an accepted task that changed no line has a gross of 0: churnRatio is null, not a division by zero', async () => {
    const { ctx, head } = await makeProject()
    const at = new Date().toISOString()
    const m = await lineMetrics(ctx, { tasks: [accepted('A', head, head, at)], tip: head })
    assert.equal(m.churnRatio, null)
    assert.equal(m.netLinesPerAccepted, 0)
  })

  test('computeMetrics on a new project: zero counts, null ratios, both windows, the human queue and today\'s budget', async () => {
    const { ctx } = await makeProject()
    const m = await computeMetrics(ctx)
    assert.equal(m.window.hours, WINDOW_HOURS)
    assert.ok(!Number.isNaN(Date.parse(m.at)))
    for (const window of [m.allTime, m.last24h]) {
      assert.equal(window.attempts, 0)
      assert.equal(window.accepted, 0)
      for (const name of ['falseDoneRate', 'acceptRate', 'wastedRunRate', 'churnRatio', 'netLinesPerAccepted', 'secondsPerAccepted']) {
        assert.equal(window[name], null, `${name} must be null with a zero denominator`)
      }
    }
    assert.equal(m.ticksSinceAccept, 0)
    assert.deepEqual(m.humanQueue, { awaitingReview: 0, openEscalations: 0 })
    assert.equal(m.frontier.calls, 0)
    assert.equal(m.frontier.usd, 0)
    assert.match(m.frontier.day, /^\d{4}-\d{2}-\d{2}$/)
  })

  test('computeMetrics reads the ledger, the journal and the state; the frontier counters are today\'s', async () => {
    const { ctx, head } = await makeProject()
    const one = await change(ctx, head, { 'src/a.txt': lines(3, 'a') })
    const at = new Date(Date.now() - HOUR).toISOString()
    const tasks = [
      accepted('A', head, one, at),
      task('B', [attempt(1, { outcome: 'no-change', endedAt: at })], { status: 'accepted' }),
    ]
    const state = { ...loadState(ctx), integration: one, tick: 9, lastAcceptTick: 6, budget: { day: '2000-01-01', frontierCalls: 7, frontierUsd: 3 } }
    const events = [{ ts: at, seq: 1, type: 'attempt.end', taskId: 'A', attempt: 1, outcome: 'accepted', ended: 'normal', claimedDone: true, ms: 3000 }]
    const m = await computeMetrics(ctx, { state, tasks, events, escalations: [{ id: 'E0001' }, { id: 'E0002' }] })
    assert.equal(m.allTime.attempts, 2)
    assert.equal(m.allTime.accepted, 1)
    assert.equal(m.allTime.falseDoneRate, 0.5)
    assert.equal(m.allTime.acceptRate, 0.5)
    assert.equal(m.allTime.wastedRunRate, 0.5)
    assert.equal(m.allTime.churnRatio, 0)
    assert.equal(m.allTime.netLinesPerAccepted, 3)
    assert.equal(m.last24h.accepted, 1)
    assert.equal(m.ticksSinceAccept, 3)
    assert.deepEqual(m.humanQueue, { awaitingReview: 2, openEscalations: 2 })
    assert.deepEqual({ calls: m.frontier.calls, usd: m.frontier.usd }, { calls: 0, usd: 0 }, 'a budget of another day counts for nothing today')
    assert.notEqual(m.frontier.day, '2000-01-01')
  })

  test('the name of a metric appears only where it means that metric (the envelope can be searched by name)', async () => {
    const { ctx } = await makeProject()
    const m = await computeMetrics(ctx)
    const count = (node, key) => {
      if (Array.isArray(node)) return node.reduce((sum, item) => sum + count(item, key), 0)
      if (node === null || typeof node !== 'object') return 0
      return Object.entries(node).reduce((sum, [name, value]) => sum + (name === key ? 1 : 0) + count(value, key), 0)
    }
    for (const name of ['attempts', 'accepted', 'falseDoneRate', 'acceptRate', 'wastedRunRate', 'tamperEvents', 'scopeViolations', 'tooLarge', 'kills', 'verifier', 'unsupportedFindings', 'churnRatio', 'netLinesPerAccepted', 'secondsPerAccepted']) {
      assert.equal(count(m, name), 2, `${name} appears once per window`)
    }
    for (const name of ['ticksSinceAccept', 'humanQueue', 'frontier']) assert.equal(count(m, name), 1, name)
  })

  test('metricsLines and metricsHeadline name the metrics and show n/a for null', async () => {
    const { ctx } = await makeProject()
    const m = await computeMetrics(ctx)
    const text = metricsLines(m).join('\n')
    for (const name of ['attempts', 'accepted', 'falseDoneRate', 'acceptRate', 'wastedRunRate', 'tamperEvents', 'scopeViolations', 'tooLarge', 'kills', 'verifier', 'unsupportedFindings', 'churnRatio', 'netLinesPerAccepted', 'ticksSinceAccept', 'humanQueue', 'frontier', 'secondsPerAccepted']) {
      assert.ok(text.includes(name), `the text names ${name}`)
    }
    assert.ok(text.includes('n/a | n/a'))
    const headline = metricsHeadline(m)
    assert.ok(!headline.includes('\n'))
    assert.ok(headline.includes('falseDoneRate n/a/n/a'))
  })
})
